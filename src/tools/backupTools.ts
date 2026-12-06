import { captureNoteChange } from './support/noteChange';
import { unlink } from 'node:fs/promises';
import type { ToolContext, ToolModule } from '../types';
import { fileToolInput, readToolFile, requiredText, withFileCommit } from './support/fileAccess';
import { isSensitiveFile, saveFileBackup, sourceFingerprint } from './support/fileBackups';
import { authorizedLineRange, recheckToolPath, resolveToolPath } from './support/pathUtils';
import { readBackup, restoreBackup } from './support/fileRestore';
import { WRITING_RULE_FILENAME } from '../orchestration/context/writingRules';
import { posix } from 'node:path';

export const backupToolName = 'BackupFile';
export const deleteToolName = 'DeleteFile';
export const restoreToolName = 'RestoreFile';

const inputSchema = {
	type: 'object',
	properties: { file_path: { type: 'string' } },
	required: ['file_path'],
	additionalProperties: false,
};

async function prepareTarget(input: unknown, ctx: ToolContext) {
	if (ctx.permissions.executionMode !== 'full-access') throw new Error('此工具只在完全访问模式下可用。');
	const path = await resolveToolPath(ctx, requiredText(fileToolInput(input, ['file_path']), 'file_path'), 'write');
	if (!path.stat?.isFile()) throw new Error('请选择一个普通文件。');
	if (authorizedLineRange(ctx, path)) throw new Error('本次仅授权了部分行，请选择整个文件。');
	return path;
}

const restoreSchema = {
	type: 'object',
	properties: { file_path: { type: 'string' }, backup_path: { type: 'string' } },
	required: ['file_path', 'backup_path'],
	additionalProperties: false,
};

export const backupTools: ToolModule = () => [{
	name: backupToolName,
	description: 'Full access only. Back up the exact current bytes of one existing file into the vault’s private backups directory and return the backup path. Write, Edit and DeleteFile already back up protected locations on their own; use this before a command that may change such a file, or when the user asks for a copy. The returned path can be passed to RestoreFile.',
	inputSchema,
	isReadOnly: false,
	async prepare(input, ctx) {
		const path = await prepareTarget(input, ctx);
		return { independent: true, run: async () => {
			const result = await saveFileBackup(ctx, path);
			await ctx.recordAudit?.({ kind: 'checkpoint', id: ctx.task.id, at: Date.now(), path: result.source, backup: result.backup });
			return JSON.stringify(result);
		} };
	},
}, {
	name: deleteToolName,
	destructive: true,
	description: 'Full access only. Permanently delete one existing file. Use Read first for ordinary vault files. External, Obsidian configuration and .scribe-ai files are backed up automatically before removal, including binary files. Directories are not supported.',
	inputSchema,
	isReadOnly: false,
	async prepare(input, ctx) {
		const path = await prepareTarget(input, ctx);
		const generic = ctx.task.request.workspace?.mode === 'directory';
		if (await ctx.projectRules?.include(path.absolutePath)) throw new Error('已发现适用的项目规则，请核对后重新提交删除。');
		const sensitive = isSensitiveFile(ctx, path);
		const reading = ctx.readFiles.get(path.absolutePath);
		if (!reading && !sensitive) throw new Error(generic ? '删除工作区内文件前，请使用 Read 读取其最新内容。' : '删除库内普通文件前，请使用 Read 读取其最新内容。');
		const writingRule = path.vaultPath && posix.basename(path.vaultPath).toLowerCase() === WRITING_RULE_FILENAME.toLowerCase();
		return {
			...(writingRule ? { approval: { title: '删除文件', target: generic ? path.absolutePath : path.displayPath, humanRequired: true,
				reason: '可信的写作规则会影响此目录后续的聊天任务。' } } : { independent: true }),
			run: () => withFileCommit(path, async () => {
				const current = await recheckToolPath(ctx, path, 'write');
				const fingerprint = await sourceFingerprint(ctx, current);
				if (reading && reading !== fingerprint) throw new Error('文件已变化，请重新读取。');
				// 受保护位置在删除前自动留存当前字节。
				const backup = sensitive ? (await saveFileBackup(ctx, current)).backup : undefined;
				const latest = await recheckToolPath(ctx, current, 'write');
				if (current.stat?.mtimeMs !== latest.stat?.mtimeMs || current.stat?.ctimeMs !== latest.stat?.ctimeMs
					|| current.stat?.size !== latest.stat?.size) throw new Error('文件已变化，请重新读取。');
				ctx.signal.throwIfAborted();
				const change = ctx.recordFileChange && !generic && !sensitive && latest.vaultPath?.toLowerCase().endsWith('.md')
					? captureNoteChange(latest.vaultPath, await readToolFile(ctx, latest), '') : undefined;
				ctx.signal.throwIfAborted();
				await unlink(latest.absolutePath);
				await ctx.recordFileChange?.({ path: latest.displayPath, ...(generic && { absolutePath: latest.absolutePath }), operation: 'deleted', change, backup, ...(ctx.toolName && { tool: ctx.toolName }) });
				ctx.readFiles.delete(latest.absolutePath);
				return `已删除 ${path.displayPath}。` + (backup ? `\n删除前的版本已备份到 ${backup}。` : '');
			}),
		};
	},
}, {
	name: restoreToolName,
	destructive: true,
	description: 'Full access only. Restore one file from a BackupFile copy. The backup must belong to that exact path. Current bytes are backed up first so the restore can itself be undone. Identical content is left untouched.',
	inputSchema: restoreSchema,
	isReadOnly: false,
	async prepare(input, ctx) {
		if (ctx.permissions.executionMode !== 'full-access') throw new Error('此工具只在完全访问模式下可用。');
		const fields = fileToolInput(input, ['file_path', 'backup_path']);
		const backupPath = requiredText(fields, 'backup_path');
		// 目标可能已被删除，恢复时要能重新建出来。
		const path = await resolveToolPath(ctx, requiredText(fields, 'file_path'), 'write', { allowMissing: true });
		if (path.stat && !path.stat.isFile()) throw new Error('请选择一个普通文件。');
		if (authorizedLineRange(ctx, path)) throw new Error('本次仅授权了部分行，请选择整个文件。');
		if (await ctx.projectRules?.include(path.absolutePath)) throw new Error('已发现适用的项目规则，请核对后重新提交恢复。');
		const backup = await readBackup(ctx, backupPath, path);
		const writingRule = path.vaultPath && posix.basename(path.vaultPath).toLowerCase() === WRITING_RULE_FILENAME.toLowerCase();
		return {
			...(writingRule ? { approval: { title: '恢复写作规则', target: path.displayPath, humanRequired: true,
				reason: '将用备份恢复这份写作规则。它会影响此目录后续的聊天任务。' } } : { independent: true }),
			run: () => withFileCommit(path, async () => {
				const at = Date.now();
				const outcome = await restoreBackup(ctx, path, backup).catch(async (error: unknown) => {
					const message = error instanceof Error ? error.message : String(error);
					await ctx.recordRollback?.({ checkpoint: backup.checkpoint, path: path.displayPath, target: backupPath,
						result: 'failed', at, error: message }).catch(() => {});
					throw error;
				});
				await ctx.recordRollback?.({ checkpoint: backup.checkpoint, path: path.displayPath, target: backupPath,
					result: outcome.result, at, bytes: outcome.bytes, ...(outcome.undo && { undo: outcome.undo }) });
				if (outcome.result === 'unchanged') return `${path.displayPath} 与该备份内容相同，未改动文件。`;
				await ctx.recordFileChange?.({ path: path.displayPath, ...(ctx.task.request.workspace?.mode === 'directory' && { absolutePath: path.absolutePath }), operation: outcome.undo ? 'modified' : 'created',
					backup: backupPath, bytes: { before: outcome.previousBytes, after: outcome.bytes },
					beforeHash: outcome.previousHash, afterHash: backup.fingerprint,
					omittedReason: '回退按字节恢复，前后全文见备份。', tool: ctx.toolName, callId: ctx.toolCallId });
				return `已把 ${path.displayPath} 恢复为备份 ${backupPath} 的内容（${outcome.bytes} 字节）。`
					+ (outcome.undo ? `\n恢复前的版本已备份到 ${outcome.undo}。` : '');
			}),
		};
	},
}];

import { captureNoteChange } from './support/noteChange';
import { recordAfterCommit } from './support/completion';
import { toolFailure } from './toolErrors';
import { unlink } from 'node:fs/promises';
import type { ToolContext, ToolModule } from '../types';
import { defineTool, objectSchema } from './defineTool';
import { fileFieldError, fileFingerprint, readToolFile, withFileCommit } from './support/fileAccess';
import { nonEmptyText } from './support/toolInput';
import { isSensitiveFile, recordBackup, recordBackupOnly, saveFileBackup, sourceFingerprint } from './support/fileBackups';
import { sameVersion, checkFileCommit, authorizedLineRange, recheckToolPath, resolveToolPath } from './support/pathUtils';
import { readBackup, restoreBackup } from './support/fileRestore';
import { WRITING_RULE_FILENAME } from '../orchestration/context/writingRules';
import { posix } from 'node:path';

export const backupToolName = 'BackupFile';
export const deleteToolName = 'DeleteFile';
export const restoreToolName = 'RestoreFile';

const text = { type: 'string' } as const;
const fileInputSchema = objectSchema({ file_path: text }, ['file_path']);
const restoreInputSchema = objectSchema({ file_path: text, backup_path: text }, ['file_path', 'backup_path']);

const backupOutputSchema = objectSchema({ source: text, target: text, backup: text }, ['source', 'backup']);
const deleteOutputSchema = objectSchema({ path: text, backup: text }, ['path']);
const restoreOutputSchema = {
	oneOf: [
		objectSchema({ result: { const: 'unchanged' }, path: text }, ['result', 'path']),
		objectSchema({
			result: { const: 'restored' },
			path: text,
			backup: text,
			bytes: { type: 'integer', minimum: 0 },
			undo: text,
		}, ['result', 'path', 'backup', 'bytes']),
	],
} as const;

function requireFullAccess(ctx: ToolContext): void {
	if (ctx.permissions.executionMode !== 'full-access') throw new Error('Requires full access.');
}

async function prepareTarget(filePath: string, ctx: ToolContext) {
	const path = await resolveToolPath(ctx, nonEmptyText(filePath, 'file_path'), 'write');
	if (!path.stat?.isFile()) throw new Error('Select a regular file.');
	if (authorizedLineRange(ctx, path)) throw new Error('Only some lines are authorized. Select the whole file.');
	return path;
}

const backupTool = defineTool({
	name: backupToolName,
	description: 'Full access only. Back up the exact current bytes of one existing file into the vault’s private backups directory and return the backup path. Write, Edit and DeleteFile already back up protected locations on their own; use this before a command that may change such a file, or when the user asks for a copy. The returned path can be passed to RestoreFile.',
	inputSchema: fileInputSchema,
	outputSchema: backupOutputSchema,
	isReadOnly: false,
	effects: ['file-write', 'outside-vault'],
	asyncPreparation: true,
	beforeValidate: requireFullAccess,
	fieldError: fileFieldError,
	async prepare(input, ctx) {
		const path = await prepareTarget(input.file_path, ctx);
		return {
			independent: true as const,
			run: async () => {
				const result = await saveFileBackup(ctx, path);
				if (ctx.completion) ctx.completion.fileCommitted = true;
				await recordBackup(ctx, result.source, result.backup);
				return result;
			},
		};
	},
	render: (output) => JSON.stringify(output),
});

const deleteTool = defineTool({
	name: deleteToolName,
	destructive: true,
	description: 'Full access only. Permanently delete one existing file. Use Read first for ordinary vault files. External, Obsidian configuration and .scribe-ai files are backed up automatically before removal, including binary files. Directories are not supported.',
	inputSchema: fileInputSchema,
	outputSchema: deleteOutputSchema,
	isReadOnly: false,
	effects: ['file-delete', 'file-write', 'outside-vault'],
	asyncPreparation: true,
	beforeValidate: requireFullAccess,
	fieldError: fileFieldError,
	async prepare(input, ctx) {
		const path = await prepareTarget(input.file_path, ctx);
		const generic = ctx.task.request.workspace?.mode === 'directory';
		if (await ctx.projectRules?.include(path.absolutePath)) throw new Error('New project rules found. Review them before resubmitting the deletion.');
		const sensitive = isSensitiveFile(ctx, path);
		const reading = ctx.readFiles.get(path.absolutePath);
		if (!reading && !sensitive) throw new Error(generic ? 'Use Read before deleting a workspace file to verify its latest contents.' : 'Use Read before deleting a regular vault file to verify its latest contents.');
		const writingRule = path.vaultPath && posix.basename(path.vaultPath).toLowerCase() === WRITING_RULE_FILENAME.toLowerCase();
		return {
			...(writingRule ? { approval: { title: 'Delete file', target: generic ? path.absolutePath : path.displayPath, humanRequired: true as const,
				reason: 'Trusted writing rules affect future chats in this directory.' } } : { independent: true as const }),
			run: () => withFileCommit(path, async () => {
				const current = await recheckToolPath(ctx, path, 'write');
				// 同一份原文同时用于核对已读版本和生成变更记录，最后一次身份检查后不再读取。
				const note = ctx.recordFileChange && !generic && !sensitive && current.vaultPath?.toLowerCase().endsWith('.md')
					? current.vaultPath : undefined;
				const before = note ? await readToolFile(ctx, current, 'disk') : undefined;
				if (!sensitive && reading !== (before === undefined ? await sourceFingerprint(ctx, current) : fileFingerprint(before))) {
					throw new Error('File changed. Read it again.');
				}
				const change = note ? captureNoteChange(note, before, '') : undefined;
				const backup = sensitive ? (await saveFileBackup(ctx, current, reading)).backup : undefined;
				try {
					const latest = await recheckToolPath(ctx, current, 'write');
					if (!path.stat || !latest.stat || !sameVersion(latest.stat, path.stat)) throw new Error('File changed. Read it again.');
					checkFileCommit(ctx, latest);
					await unlink(latest.absolutePath);
				} catch (error) {
					if (backup) await recordBackupOnly(ctx, path.displayPath, backup);
					throw error;
				}
				if (ctx.completion) ctx.completion.fileCommitted = true;
				ctx.readFiles.delete(path.absolutePath);
				await recordAfterCommit(ctx, 'file-change', () => ctx.recordFileChange?.({
					path: path.displayPath, ...(generic && { absolutePath: path.absolutePath }), operation: 'deleted', change, backup,
					bytes: { before: path.stat?.size },
					...(ctx.toolName && { tool: ctx.toolName }), ...(ctx.toolCallId && { callId: ctx.toolCallId }),
				}));
				return { path: path.displayPath, ...(backup !== undefined && { backup }) };
			}),
		};
	},
	render: (output) => `Deleted ${output.path}.` + (output.backup ? `\nBacked up the original before deletion to ${output.backup}.` : ''),
});

const restoreTool = defineTool({
	name: restoreToolName,
	destructive: true,
	description: 'Full access only. Restore one file from a BackupFile copy. The backup must belong to that exact path. Current bytes are backed up first so the restore can itself be undone. Identical content is left untouched.',
	inputSchema: restoreInputSchema,
	outputSchema: restoreOutputSchema,
	isReadOnly: false,
	effects: ['file-write', 'outside-vault'],
	asyncPreparation: true,
	beforeValidate: requireFullAccess,
	fieldError: fileFieldError,
	async prepare(input, ctx) {
		const backupPath = nonEmptyText(input.backup_path, 'backup_path');
		// 目标可能已被删除，恢复时要能重新建出来。
		const path = await resolveToolPath(ctx, nonEmptyText(input.file_path, 'file_path'), 'write', { allowMissing: true });
		if (path.stat && !path.stat.isFile()) throw new Error('Select a regular file.');
		if (authorizedLineRange(ctx, path)) throw new Error('Only some lines are authorized. Select the whole file.');
		if (await ctx.projectRules?.include(path.absolutePath)) throw new Error('New project rules found. Review them before resubmitting the restore.');
		const backup = await readBackup(ctx, backupPath, path);
		const writingRule = path.vaultPath && posix.basename(path.vaultPath).toLowerCase() === WRITING_RULE_FILENAME.toLowerCase();
		return {
			...(writingRule ? { approval: { title: 'Restore writing rules', target: path.displayPath, humanRequired: true as const,
				reason: 'Restoring these rules affects future chats in this directory.' } } : { independent: true as const }),
			run: () => withFileCommit(path, async () => {
				const at = Date.now();
				const source = { checkpoint: backup.checkpoint, path: path.displayPath, target: backupPath, at,
					...(ctx.toolCallId && { callId: ctx.toolCallId }) };
				const outcome = await restoreBackup(ctx, path, backup).catch(async (error: unknown) => {
					const progress = ctx.completion?.progress;
					try { await ctx.recordRollback?.({ ...source, result: 'failed', error: toolFailure(error).message,
						...(progress?.kind === 'backup' && { undo: progress.backup }) }); }
					catch { ctx.completion?.issues.add('rollback'); }
					throw error;
				});
				await recordAfterCommit(ctx, 'rollback', () => ctx.recordRollback?.({ ...source,
					result: outcome.result, bytes: outcome.bytes, ...(outcome.undo && { undo: outcome.undo }) }));
				if (outcome.result === 'unchanged') return { result: 'unchanged' as const, path: path.displayPath };
				await recordAfterCommit(ctx, 'file-change', () => ctx.recordFileChange?.({ path: path.displayPath,
					...(ctx.task.request.workspace?.mode === 'directory' && { absolutePath: path.absolutePath }), operation: outcome.undo ? 'modified' : 'created',
					backup: backupPath, bytes: { before: outcome.previousBytes, after: outcome.bytes },
					beforeHash: outcome.previousHash, afterHash: backup.fingerprint,
					omittedReason: 'Restore exact bytes. See backups for both versions.', tool: ctx.toolName, callId: ctx.toolCallId }));
				return {
					result: 'restored' as const,
					path: path.displayPath,
					backup: backupPath,
					bytes: outcome.bytes,
					...(outcome.undo !== undefined && { undo: outcome.undo }),
				};
			}),
		};
	},
	render(output) {
		if (output.result === 'unchanged') return `${output.path} matches this backup. File unchanged.`;
		return `Restored ${output.path} from backup ${output.backup} (${output.bytes} bytes).`
			+ (output.undo ? `\nBacked up the original before restoration to ${output.undo}.` : '');
	},
});

export const backupTools: ToolModule = () => [backupTool, deleteTool, restoreTool].map(tool => ({ ...tool }));

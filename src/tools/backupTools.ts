import { captureNoteChange } from './support/noteChange';
import { unlink } from 'node:fs/promises';
import type { ToolContext, ToolModule } from '../types';
import { fileToolInput, readToolFile, requiredText, withFileCommit } from './support/fileAccess';
import { isSensitiveFile, requireFileBackup, saveFileBackup, sourceFingerprint } from './support/fileBackups';
import { authorizedLineRange, recheckToolPath, resolveToolPath } from './support/pathUtils';
import { WRITING_RULE_FILENAME } from '../orchestration/context/writingRules';
import { posix } from 'node:path';

export const backupToolName = 'BackupFile';
export const deleteToolName = 'DeleteFile';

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

export const backupTools: ToolModule = () => [{
	name: backupToolName,
	description: 'Full access only. Back up the exact current bytes of one existing file in the vault’s private backups directory. Before editing or deleting an existing external, Obsidian configuration or .scribe-ai file, call this tool. The backup must match the version to be changed. For editing, Read is also required.',
	inputSchema,
	isReadOnly: false,
	async prepare(input, ctx) {
		const path = await prepareTarget(input, ctx);
		return { independent: true, run: async () => JSON.stringify(await saveFileBackup(ctx, path)) };
	},
}, {
	name: deleteToolName,
	description: 'Full access only. Permanently delete one existing file. Use Read first for ordinary vault files. For external, Obsidian configuration or .scribe-ai files, a current BackupFile copy is required, including for binary files. Directories are not supported.',
	inputSchema,
	isReadOnly: false,
	async prepare(input, ctx) {
		const path = await prepareTarget(input, ctx);
		const sensitive = isSensitiveFile(ctx, path);
		const reading = ctx.readFiles.get(path.absolutePath);
		if (!reading && !sensitive) throw new Error('删除库内普通文件前，请使用 Read 读取其最新内容。');
		const writingRule = path.vaultPath && posix.basename(path.vaultPath).toLowerCase() === WRITING_RULE_FILENAME.toLowerCase();
		return {
			...(writingRule ? { approval: { title: '删除文件', target: path.displayPath, humanRequired: true,
				reason: '可信的写作规则会影响此目录后续的聊天任务。' } } : { independent: true }),
			run: () => withFileCommit(path, async () => {
				const current = await recheckToolPath(ctx, path, 'write');
				const fingerprint = await sourceFingerprint(ctx, current);
				if (reading && reading !== fingerprint) throw new Error('文件已变化，请重新读取。');
				const backup = sensitive ? await requireFileBackup(ctx, current, fingerprint) : undefined;
				const latest = await recheckToolPath(ctx, current, 'write');
				if (current.stat?.mtimeMs !== latest.stat?.mtimeMs || current.stat?.ctimeMs !== latest.stat?.ctimeMs
					|| current.stat?.size !== latest.stat?.size) throw new Error('文件已变化，请重新读取和备份。');
				ctx.signal.throwIfAborted();
				const change = ctx.recordFileChange && !sensitive && latest.vaultPath?.toLowerCase().endsWith('.md')
					? captureNoteChange(latest.vaultPath, await readToolFile(ctx, latest), '') : undefined;
				ctx.signal.throwIfAborted();
				await unlink(latest.absolutePath);
				await ctx.recordFileChange?.({ path: latest.displayPath, operation: 'deleted', change, backup });
				ctx.readFiles.delete(latest.absolutePath);
				return `已删除 ${path.displayPath}。`;
			}),
		};
	},
}];

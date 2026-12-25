import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import type { ToolContext } from '../../types';
import type { ToolOperation } from '../defineTool';
import type { FileChangeResult } from './fileToolResults';
import { checkFileCommit, authorizedLineRange, openToolFile, recheckToolPath, resolveToolPath, sameVersion } from './pathUtils';
import type { ResolvedToolPath } from './pathUtils';
import { isSensitiveFile, recordBackupOnly, saveFileBackup, sourceFingerprint } from './fileBackups';
import { captureFileDiff, privateDiffPath } from '../../fileDiff';
import { captureNoteChange } from './noteChange';
import { recordAfterCommit } from './completion';
import { WRITING_RULE_FILENAME } from '../../orchestration/context/writingRules';

export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const TEXT_LINE_BREAK = /\r\n|[\r\n]/u;
const committingFiles = new Set<string>();

export function fileFingerprint(text: string): string {
	return createHash('sha256').update(text).digest('hex');
}

/** 只格式化公共校验器给出的声明字段，保留原有的修正提示。 */
export function fileFieldError(field: string): string {
	switch (field) {
		case 'offset': return 'offset must be an integer of at least 0.';
		case 'limit': return 'limit must be an integer of at least 1.';
		case 'annotations_only': return 'annotations_only must be a boolean.';
		case 'replace_all': return 'replace_all must be a boolean.';
		case 'cell_type': return 'cell_type must be code or markdown.';
		case 'edit_mode': return 'Invalid edit_mode.';
		default: return `${field} must be nonempty text.`;
	}
}

export function checkTextSize(text: string): void {
	if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) throw new Error('File exceeds the 2 MB text limit.');
	if (text.includes('\0')) throw new Error('Binary file cannot be processed as text.');
}

async function readDiskFile(ctx: ToolContext, path: ResolvedToolPath): Promise<Buffer> {
	const { file, size } = await openToolFile(path);
	try {
		if (size > MAX_TEXT_BYTES) throw new Error('File exceeds the 2 MB text limit.');
		return await file.readFile({ signal: ctx.signal });
	} finally {
		await file.close();
	}
}

export async function readToolFile(ctx: ToolContext, path: ResolvedToolPath, source: 'vault' | 'disk' = 'vault'): Promise<string> {
	if (!path.stat?.isFile()) throw new Error('Select a file.');
	if (path.stat.size > MAX_TEXT_BYTES) throw new Error('File exceeds the 2 MB text limit.');
	ctx.signal.throwIfAborted();
	const file = source === 'vault' && !path.cacheOutput && ctx.task.request.workspace?.mode !== 'directory' && path.vaultPath && !isSensitiveFile(ctx, path) ? ctx.app.vault.getFileByPath(path.vaultPath) : null;
	const bytes = file
		? await ctx.app.vault.readBinary(file)
		: await readDiskFile(ctx, path);
	ctx.signal.throwIfAborted();
	const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	checkTextSize(text);
	return text;
}

/** 删除和恢复也接受二进制文件。能保留文本时复用同一次读取核对版本，否则仍按字节核对。 */
export async function fileVersionForChange(ctx: ToolContext, path: ResolvedToolPath, keepText: boolean) {
	if (keepText && path.stat && path.stat.size <= MAX_TEXT_BYTES) {
		const text = await readToolFile(ctx, path, 'disk').catch(() => undefined);
		if (text !== undefined) return { fingerprint: fileFingerprint(text), text };
	}
	return { fingerprint: await sourceFingerprint(ctx, path), text: undefined };
}

export function allowFileDiff(ctx: ToolContext, path: ResolvedToolPath) {
	return Boolean(ctx.recordFileChange) && !isSensitiveFile(ctx, path)
		&& !privateDiffPath(path.requestedPath) && !privateDiffPath(path.absolutePath);
}

export async function prepareFileMutation(
	ctx: ToolContext,
	input: string,
	update: (before: string | undefined, requireFullRead: () => void) => string,
	options: { allowMissing?: boolean; createAt?: string; unboundQuote?: string; annotation?: { key: string; oldText: string; newText: string } } = {},
): Promise<ToolOperation<FileChangeResult>> {
	const path = await resolveToolPath(ctx, input, 'write', { ...options, requestApproval: true });
	if (options.createAt !== undefined && (path.stat || path.absolutePath !== options.createAt || path.requiresApproval)) {
		throw new Error('Target exists or write location or permissions changed. Confirm again.');
	}
	const generic = ctx.task.request.workspace?.mode === 'directory';
	if (await ctx.projectRules?.include(path.absolutePath)) {
		throw new Error('New project rules found. Review the rules in the next request before resubmitting the change.');
	}
	if (authorizedLineRange(ctx, path)) throw new Error('Only some lines are authorized. Select the whole file before editing.');
	if (ctx.createOnlyPath && (path.stat || path.vaultPath !== ctx.createOnlyPath || isSensitiveFile(ctx, path) || !/\.md$/iu.test(path.vaultPath))) {
		throw new Error('The pending creation no longer corresponds to a new vault note. Recheck.');
	}
	let before: string | undefined;
	if (path.stat) {
		const readPath = await recheckToolPath(ctx, path, 'read');
		before = await readToolFile(ctx, readPath);
	}
	const fingerprint = before === undefined ? undefined : fileFingerprint(before);
	const fullRead = fingerprint !== undefined && ctx.readDelivery.hasFullRead(path.absolutePath, fingerprint);
	if (fingerprint && ctx.readFiles.get(path.absolutePath) !== fingerprint
		&& (!fullRead || isSensitiveFile(ctx, path))) {
		throw new Error('Use Read to check the latest contents before modifying an existing file.');
	}
	const requireFullRead = () => {
		if (fingerprint && !fullRead) {
			throw new Error('Use Read to read the entire same version before overwriting. Request fewer lines per call if truncated or use Edit for partial changes.');
		}
	};
	const request = options.annotation;
	if (options.unboundQuote && before !== undefined && path.vaultPath && !generic && ctx.permissions.executionMode === 'auto-review') {
		ctx.checkUnboundAnnotationEdit?.(path.vaultPath, before, options.unboundQuote);
	}
	if (request && (before === undefined || generic || !path.vaultPath || isSensitiveFile(ctx, path) || !ctx.prepareAnnotationEdit)) {
		throw new Error('No annotation editing permission for this file.');
	}
	const annotation = request && ctx.prepareAnnotationEdit!(path.vaultPath!, before!, request.key, request.oldText, request.newText);
	const proposed = annotation ? annotation.after : update(before, requireFullRead);
	checkTextSize(proposed);
	if (before === proposed) throw new Error('File contents unchanged.');
	const mode = ctx.permissions.executionMode;
	const external = path.vaultPath === undefined;
	const writingRule = path.vaultPath && posix.basename(path.vaultPath).toLowerCase() === WRITING_RULE_FILENAME.toLowerCase();
	const direct = mode === 'full-access' && !writingRule && !ctx.createOnlyPath;
	const editableNote = !generic && path.vaultPath && /\.md$/iu.test(path.vaultPath) && !isSensitiveFile(ctx, path);
	const reason = writingRule ? 'Trusted writing rules affect future chats in this directory.'
		: external ? (generic ? 'This writes outside the workspace.' : 'This writes outside the current vault.') : undefined;
	return {
		...(direct ? { independent: true } : {
			approval: { title: before === undefined ? 'Create file' : 'Modify file', target: generic ? path.absolutePath : path.displayPath, before, after: proposed,
				...(editableNote && { editableNote: true as const }),
				...(annotation && mode === 'auto-review' && !writingRule && { annotationReview: {
					evidence: annotation.evidence,
					replacement: annotation.replacement,
					async verify() {
						const current = await recheckToolPath(ctx, path, 'read');
						if (authorizedLineRange(ctx, current) || await readToolFile(ctx, current) !== before) {
							throw new Error('The annotated note or readable range changed before review.');
						}
						annotation.verify();
					},
				} }),
				...((annotation || reason) && { reason: [reason, annotation?.reason].filter(Boolean).join('\n') }), ...((writingRule || ctx.createOnlyPath) && { humanRequired: true }),
				...(editableNote && before === undefined && { fileCreate: true as const }) },
		}),
		run: (editedContent) => withFileCommit<FileChangeResult>(path, async () => {
			const after = editedContent ?? proposed;
			const revised = after !== proposed;
			if (revised) checkTextSize(after);
			await ctx.beforeFileCommit?.();
			const current = await recheckToolPath(ctx, path, 'write', options);
			ctx.signal.throwIfAborted();
			if (revised && before === after) {
				if (await readToolFile(ctx, current) !== before) throw new Error('File changed. Read and confirm again.');
				if (ctx.batchEntry) ctx.batchEntry.textVerified = true;
				return { operation: 'unchanged' as const, path: path.displayPath, approvedText: after };
			}
			// 隐藏目录（如 .scribe-ai 和配置目录）不在 Obsidian 索引里，vault.create 会返回空；与读取通道一致改走磁盘原子写入。
			const guarded = isSensitiveFile(ctx, current);
			const vaultPath = generic || guarded ? undefined : current.vaultPath;
			const file = vaultPath ? ctx.app.vault.getFileByPath(vaultPath) : null;
			let backup: string | undefined;
			checkFileCommit(ctx, current);
			if (!current.stat) {
				if (vaultPath) await ctx.app.vault.create(vaultPath, after);
				else await writeFile(current.absolutePath, after, { flag: 'wx' });
			} else if (file) {
				await ctx.app.vault.process(file, (source) => {
					ctx.signal.throwIfAborted();
					if (file.path !== current.vaultPath || source !== before) throw new Error('File changed. Read and confirm again.');
					annotation?.verify();
					checkFileCommit(ctx, current);
					return after;
				});
			} else if (vaultPath) {
				await ctx.app.vault.adapter.process(vaultPath, (source) => {
					ctx.signal.throwIfAborted();
					if (source !== before) throw new Error('File changed. Read and confirm again.');
					annotation?.verify();
					checkFileCommit(ctx, current);
					return after;
				});
			} else {
				backup = await replaceDiskFile(ctx, current, before, after, !generic || guarded);
			}
			if (ctx.completion) ctx.completion.fileCommitted = true;
			ctx.readFiles.set(current.absolutePath, fileFingerprint(after));
			let annotationReceipt = '';
			if (annotation) {
				try {
					const saved = await annotation.commit(after);
					if (!saved) ctx.completion?.issues.add('annotation');
					annotationReceipt = saved ? 'Annotation handled and replacement location saved.' : 'Text changed. Recheck annotation location or content. Resolution was not recorded.';
				} catch {
					ctx.completion?.issues.add('annotation');
					annotationReceipt = 'Text changed but saving annotation status failed. Check the annotation without repeating the edit.';
				}
			}
			const operation = before === undefined ? 'created' : 'modified';
			const privateFile = guarded || privateDiffPath(current.absolutePath) || privateDiffPath(current.requestedPath);
			const noteChange = vaultPath && !privateFile ? captureNoteChange(vaultPath, before, after) : undefined;
			const diff = ctx.recordFileChange && !privateFile && !noteChange ? captureFileDiff(before, after) : undefined;
			// 没记全文就要说明原因；敏感文件按约定只留元数据。
			const omittedReason = noteChange && !('omitted' in noteChange) ? undefined
				: privateFile ? 'Sensitive file. Only metadata recorded.'
				: diff ? 'Only the changed lines and nearby context are saved.' : 'Snapshots exceed the size limit.';
			await recordAfterCommit(ctx, 'file-change', () => ctx.recordFileChange?.({
				path: current.displayPath, ...(generic && { absolutePath: current.absolutePath }), operation, change: noteChange, backup,
				...(diff && { diff }),
				...(ctx.toolCallId && { callId: ctx.toolCallId }),
				bytes: { ...(before !== undefined && { before: Buffer.byteLength(before) }), after: Buffer.byteLength(after) },
				...(omittedReason && { omittedReason }), ...(ctx.toolName && { tool: ctx.toolName }) }));
			// 在单文件提交锁内核对最终批准的正文。重读不扩大权限，也不把内容再次发送给模型。
			if (ctx.batchEntry && (ctx.toolName === 'Write' || ctx.toolName === 'Edit')) {
				try {
					ctx.checkAccess?.();
					const saved = await resolveToolPath(ctx, current.requestedPath, 'read');
					if (saved.absolutePath === current.absolutePath && !authorizedLineRange(ctx, saved)
						&& await readToolFile(ctx, saved, 'disk') === after) {
						ctx.checkAccess?.();
						ctx.batchEntry.textVerified = true;
					}
				} catch {
					// 已提交的变更不能当成从未执行。批量入口会停止剩余项并报告未能核实。
				}
			}
			const snapshot = noteChange && !('omitted' in noteChange) && noteChange.before === undefined
				? { path: noteChange.path, after: noteChange.after } : noteChange;
			return {
				path: path.displayPath, operation,
				...(snapshot && { noteChange: snapshot }), ...(backup && { backup }),
				...(annotationReceipt && { annotationReceipt }), ...(revised && { approvedText: after }),
			};
		}),
	};
}

async function replaceDiskFile(
	ctx: ToolContext,
	path: ResolvedToolPath,
	before: string | undefined,
	after: string,
	keepBackup = true,
): Promise<string | undefined> {
	const staging = await mkdtemp(join(dirname(path.absolutePath), '.scribe-ai-'));
	let committed = false;
	let backup: string | undefined;
	try {
		const temp = join(staging, 'content');
		await writeFile(temp, after, { mode: 0o600 });
		await chmod(temp, (path.stat?.mode ?? 0o600) & 0o777);
		// 受保护位置在提交前自动留存当前字节，模型不必先单独备份。
		backup = keepBackup ? (await saveFileBackup(ctx, path)).backup : undefined;
		const current = await recheckToolPath(ctx, path, 'write');
		if (await readToolFile(ctx, current, 'disk') !== before) throw new Error('File changed. Read and confirm again.');
		// 句柄关闭前路径可能已被替换，或同一文件已被原地改写。
		const latest = await recheckToolPath(ctx, current, 'write');
		if (!latest.stat || !current.stat || !sameVersion(latest.stat, current.stat)) throw new Error('File changed. Read and confirm again.');
		checkFileCommit(ctx, latest);
		await rename(temp, latest.absolutePath);
		committed = true;
		return backup;
	} catch (error) {
		if (backup) await recordBackupOnly(ctx, path.displayPath, backup);
		throw error;
	} finally {
		const clean = () => rm(staging, { recursive: true, force: true });
		if (committed) await recordAfterCommit(ctx, 'cleanup', clean);
		else await clean().catch(() => {});
	}
}

// 直接修改磁盘时，按文件身份保护最终核对和提交。
export async function withFileCommit<T>(path: ResolvedToolPath, commit: () => Promise<T>): Promise<T> {
	// 原子替换和删除重建会改变文件标识。两种标识都保留到本次变更登记结束。
	const keys = ['path:' + path.absolutePath];
	if (path.stat) keys.push(`file:${path.stat.dev}:${path.stat.ino}`);
	if (keys.some(key => committingFiles.has(key))) throw new Error('Another task is modifying this file. Read and confirm again later.');
	for (const key of keys) committingFiles.add(key);
	try {
		return await commit();
	} finally {
		for (const key of keys) committingFiles.delete(key);
	}
}

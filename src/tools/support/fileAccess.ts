import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import type { PreparedTool, ToolContext } from '../../types';
import { authorizedLineRange, openToolFile, recheckToolPath, resolveToolPath } from './pathUtils';
import type { ResolvedToolPath } from './pathUtils';
import { isSensitiveFile, requireFileBackup } from './fileBackups';
import { captureNoteChange } from './noteChange';
import { WRITING_RULE_FILENAME } from '../../orchestration/context/writingRules';

export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const TEXT_LINE_BREAK = /\r\n|[\r\n]/u;
const committingFiles = new Set<string>();

export function fileFingerprint(text: string): string {
	return createHash('sha256').update(text).digest('hex');
}

export function fileToolInput(input: unknown, fields: string[]): Record<string, unknown> {
	if (input === null || typeof input !== 'object' || Array.isArray(input)
		|| Object.keys(input).some((key) => !fields.includes(key))) {
		throw new Error('工具参数无效。');
	}
	return input as Record<string, unknown>;
}

export function requiredText(input: Record<string, unknown>, key: string, allowEmpty = false): string {
	const value = Object.prototype.hasOwnProperty.call(input, key) ? input[key] : undefined;
	if (typeof value !== 'string' || (!allowEmpty && !value.trim())) throw new Error(`参数 ${key} 必须是有效的文本。`);
	return value;
}

export function checkTextSize(text: string): void {
	if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) throw new Error('文件超过 2 MB 的文本处理限制。');
	if (text.includes('\0')) throw new Error('文件包含二进制数据，无法按文本处理。');
}

async function readDiskFile(ctx: ToolContext, path: ResolvedToolPath): Promise<Buffer> {
	const { file, size } = await openToolFile(path);
	try {
		if (size > MAX_TEXT_BYTES) throw new Error('文件超过 2 MB 的文本处理限制。');
		return await file.readFile({ signal: ctx.signal });
	} finally {
		await file.close();
	}
}

export async function readToolFile(ctx: ToolContext, path: ResolvedToolPath): Promise<string> {
	if (!path.stat?.isFile()) throw new Error('请选择一个文件。');
	if (path.stat.size > MAX_TEXT_BYTES) throw new Error('文件超过 2 MB 的文本处理限制。');
	ctx.signal.throwIfAborted();
	const file = !path.cacheOutput && path.vaultPath && !isSensitiveFile(ctx, path) ? ctx.app.vault.getFileByPath(path.vaultPath) : null;
	const bytes = file
		? await ctx.app.vault.readBinary(file)
		: await readDiskFile(ctx, path);
	ctx.signal.throwIfAborted();
	const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	checkTextSize(text);
	return text;
}

export async function prepareFileChange(
	ctx: ToolContext,
	input: string,
	update: (before: string | undefined, requireFullRead: () => void) => string,
	options: { allowMissing?: boolean } = {},
): Promise<PreparedTool> {
	const path = await resolveToolPath(ctx, input, 'write', { ...options, requestApproval: true });
	if (authorizedLineRange(ctx, path)) throw new Error('本次仅授权了部分行，请选择整个文件后再修改。');
	let before: string | undefined;
	if (path.stat) {
		if (!ctx.readFiles.has(path.absolutePath)) throw new Error('修改已有文件前，请使用 Read 读取其最新内容。');
		const readPath = await recheckToolPath(ctx, path, 'read');
		before = await readToolFile(ctx, readPath);
	}
	const fingerprint = before === undefined ? undefined : fileFingerprint(before);
	if (fingerprint && ctx.readFiles.get(path.absolutePath) !== fingerprint) {
		throw new Error('修改已有文件前，请使用 Read 读取其最新内容。');
	}
	const requireFullRead = () => {
		if (fingerprint && !ctx.readDelivery.hasFullRead(path.absolutePath, fingerprint)) {
			throw new Error('整篇覆盖前，请用 Read 读取同一版本的全部内容。结果被截短时请减小每次读取的行数；只修改部分内容时可用 Edit。');
		}
	};
	const after = update(before, requireFullRead);
	checkTextSize(after);
	if (before === after) throw new Error('文件内容没有变化。');
	const mode = ctx.permissions.executionMode;
	const external = path.vaultPath === undefined;
	const writingRule = path.vaultPath && posix.basename(path.vaultPath).toLowerCase() === WRITING_RULE_FILENAME.toLowerCase();
	const direct = mode === 'full-access' && !writingRule;
	const reason = writingRule ? '可信的写作规则会影响此目录后续的聊天任务。'
		: external ? '此操作将写入当前笔记库以外的文件。' : undefined;
	const sensitive = mode === 'full-access' && isSensitiveFile(ctx, path);
	if (sensitive && fingerprint !== undefined) await requireFileBackup(ctx, path, fingerprint);
	return {
		...(direct ? { independent: true } : {
			approval: { title: before === undefined ? '创建文件' : '修改文件', target: path.displayPath, before, after,
				...(reason && { reason }), ...(writingRule && { humanRequired: true }) },
		}),
		run: () => withFileCommit(path, async () => {
			const current = await recheckToolPath(ctx, path, 'write', options);
			ctx.signal.throwIfAborted();
			const vaultPath = sensitive ? undefined : current.vaultPath;
			const file = vaultPath ? ctx.app.vault.getFileByPath(vaultPath) : null;
			let backup: string | undefined;
			if (!current.stat) {
				if (vaultPath) await ctx.app.vault.create(vaultPath, after);
				else await writeFile(current.absolutePath, after, { flag: 'wx' });
			} else if (file) {
				await ctx.app.vault.process(file, (source) => {
					ctx.signal.throwIfAborted();
					if (file.path !== current.vaultPath || source !== before) throw new Error('文件已变化，请重新读取和确认。');
					return after;
				});
			} else if (vaultPath) {
				await ctx.app.vault.adapter.process(vaultPath, (source) => {
					ctx.signal.throwIfAborted();
					if (source !== before) throw new Error('文件已变化，请重新读取和确认。');
					return after;
				});
			} else {
				backup = await replaceDiskFile(ctx, current, before, after, sensitive ? fingerprint : undefined);
			}
			ctx.readFiles.set(current.absolutePath, fileFingerprint(after));
			const content = `${before === undefined ? '已创建' : '已更新'} ${path.displayPath}。`;
			const guarded = isSensitiveFile(ctx, current);
			const noteChange = vaultPath && !guarded ? captureNoteChange(vaultPath, before, after) : undefined;
			// 没记全文就要说明原因；敏感文件按约定只留元数据。
			const omittedReason = noteChange && !('omitted' in noteChange) ? undefined
				: guarded ? '敏感文件只记元数据，不记内容。'
				: !vaultPath ? '库外或非库内文件只记元数据，不记内容。'
				: noteChange && 'omitted' in noteChange ? '前后全文超过快照上限。'
				: '非库内 Markdown 文件只记元数据，不记内容。';
			await ctx.recordFileChange?.({ path: current.displayPath, operation: before === undefined ? 'created' : 'modified', change: noteChange, backup,
				bytes: { ...(before !== undefined && { before: Buffer.byteLength(before) }), after: Buffer.byteLength(after) },
				...(omittedReason && { omittedReason }), ...(ctx.toolName && { tool: ctx.toolName }) });
			return noteChange ? { content, noteChange } : content;
		}),
	};
}

async function replaceDiskFile(
	ctx: ToolContext,
	path: ResolvedToolPath,
	before: string | undefined,
	after: string,
	requiredBackupFingerprint: string | undefined,
): Promise<string | undefined> {
	const staging = await mkdtemp(join(dirname(path.absolutePath), '.scribe-ai-'));
	try {
		const temp = join(staging, 'content');
		await writeFile(temp, after, { mode: 0o600 });
		await chmod(temp, (path.stat?.mode ?? 0o600) & 0o777);
		const backup = requiredBackupFingerprint === undefined ? undefined : await requireFileBackup(ctx, path, requiredBackupFingerprint);
		const current = await recheckToolPath(ctx, path, 'write');
		if (await readToolFile(ctx, current) !== before) throw new Error('文件已变化，请重新读取和确认。');
		ctx.signal.throwIfAborted();
		await rename(temp, current.absolutePath);
		return backup;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

// 直接修改磁盘时，按文件身份保护最终核对和提交。
export async function withFileCommit<T>(path: ResolvedToolPath, commit: () => Promise<T>): Promise<T> {
	const key = path.stat ? `${path.stat.dev}:${path.stat.ino}` : path.absolutePath;
	if (committingFiles.has(key)) throw new Error('另一个任务正在修改此文件，请稍后重新读取和确认。');
	committingFiles.add(key);
	try {
		return await commit();
	} finally {
		committingFiles.delete(key);
	}
}

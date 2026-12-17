import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import type { PreparedTool, ToolContext } from '../../types';
import { authorizedLineRange, openToolFile, recheckToolPath, resolveToolPath } from './pathUtils';
import type { ResolvedToolPath } from './pathUtils';
import { isSensitiveFile, saveFileBackup } from './fileBackups';
import { captureNoteChange } from './noteChange';
import { WRITING_RULE_FILENAME } from '../../orchestration/context/writingRules';

export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const TEXT_LINE_BREAK = /\r\n|[\r\n]/u;
const committingFiles = new Set<string>();

export function fileFingerprint(text: string): string {
	return createHash('sha256').update(text).digest('hex');
}

export function fileToolInput(input: unknown, fields: string[]): Record<string, unknown> {
	if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('工具参数无效。请传入参数对象。');
	const unknown = Object.keys(input).filter(key => !fields.includes(key));
	if (unknown.length) {
		// 不回显参数值或任意字段文本，避免把私密数据或伪造标签带入错误回执。
		const names = unknown.filter(key => /^[a-z][a-z0-9_]{0,39}$/iu.test(key)).slice(0, 3).join('、');
		throw new Error('工具参数无效。' + (names ? '不支持 ' + names + '。' : '') + (fields.length ? '可用字段为 ' + fields.join('、') + '。' : '此处不接受额外字段。'));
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
	const file = !path.cacheOutput && ctx.task.request.workspace?.mode !== 'directory' && path.vaultPath && !isSensitiveFile(ctx, path) ? ctx.app.vault.getFileByPath(path.vaultPath) : null;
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
	options: { allowMissing?: boolean; createAt?: string; unboundQuote?: string; annotation?: { key: string; oldText: string; newText: string } } = {},
): Promise<PreparedTool> {
	const path = await resolveToolPath(ctx, input, 'write', { ...options, requestApproval: true });
	if (options.createAt !== undefined && (path.stat || path.absolutePath !== options.createAt || path.requiresApproval)) {
		throw new Error('目标已存在或写入位置及权限发生变化，请重新确认。');
	}
	const generic = ctx.task.request.workspace?.mode === 'directory';
	if (await ctx.projectRules?.include(path.absolutePath)) {
		throw new Error('已发现适用的项目规则。请核对下一次请求中提供的规则，再提交这项修改。');
	}
	if (authorizedLineRange(ctx, path)) throw new Error('本次仅授权了部分行，请选择整个文件后再修改。');
	if (ctx.createOnlyPath && (path.stat || path.vaultPath !== ctx.createOnlyPath || isSensitiveFile(ctx, path) || !/\.md$/iu.test(path.vaultPath))) {
		throw new Error('待恢复的创建操作已不再对应库内的新笔记，请重新核对。');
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
		throw new Error('修改已有文件前，请使用 Read 读取其最新内容。');
	}
	const requireFullRead = () => {
		if (fingerprint && !fullRead) {
			throw new Error('整篇覆盖前，请用 Read 读取同一版本的全部内容。结果被截短时请减小每次读取的行数；只修改部分内容时可用 Edit。');
		}
	};
	const request = options.annotation;
	if (options.unboundQuote && before !== undefined && path.vaultPath && !generic && ctx.permissions.executionMode === 'auto-review') {
		ctx.checkUnboundAnnotationEdit?.(path.vaultPath, before, options.unboundQuote);
	}
	if (request && (before === undefined || generic || !path.vaultPath || isSensitiveFile(ctx, path) || !ctx.prepareAnnotationEdit)) {
		throw new Error('当前文件没有可用的批注编辑授权。');
	}
	const annotation = request && ctx.prepareAnnotationEdit!(path.vaultPath!, before!, request.key, request.oldText, request.newText);
	const proposed = annotation ? annotation.after : update(before, requireFullRead);
	checkTextSize(proposed);
	if (before === proposed) throw new Error('文件内容没有变化。');
	const mode = ctx.permissions.executionMode;
	const external = path.vaultPath === undefined;
	const writingRule = path.vaultPath && posix.basename(path.vaultPath).toLowerCase() === WRITING_RULE_FILENAME.toLowerCase();
	const direct = mode === 'full-access' && !writingRule && !ctx.createOnlyPath;
	const editableNote = !generic && path.vaultPath && /\.md$/iu.test(path.vaultPath) && !isSensitiveFile(ctx, path);
	const reason = writingRule ? '可信的写作规则会影响此目录后续的聊天任务。'
		: external ? (generic ? '此操作将写入工作区以外的文件。' : '此操作将写入当前笔记库以外的文件。') : undefined;
	return {
		...(direct ? { independent: true } : {
			approval: { title: before === undefined ? '创建文件' : '修改文件', target: generic ? path.absolutePath : path.displayPath, before, after: proposed,
				...(editableNote && { editableNote: true as const }),
				...(annotation && mode === 'auto-review' && !writingRule && { annotationReview: {
					evidence: annotation.evidence,
					replacement: annotation.replacement,
					async verify() {
						const current = await recheckToolPath(ctx, path, 'read');
						if (authorizedLineRange(ctx, current) || await readToolFile(ctx, current) !== before) {
							throw new Error('发送审核前，批注对应笔记或读取范围已变化。');
						}
						annotation.verify();
					},
				} }),
				...((annotation || reason) && { reason: [reason, annotation?.reason].filter(Boolean).join('\n') }), ...((writingRule || ctx.createOnlyPath) && { humanRequired: true }),
				...(editableNote && before === undefined && { fileCreate: true as const }) },
		}),
		run: (editedContent) => withFileCommit(path, async () => {
			const after = editedContent ?? proposed;
			const revised = after !== proposed;
			if (revised) checkTextSize(after);
			await ctx.beforeFileCommit?.();
			const current = await recheckToolPath(ctx, path, 'write', options);
			ctx.signal.throwIfAborted();
			if (revised && before === after) {
				if (await readToolFile(ctx, current) !== before) throw new Error('文件已变化，请重新读取和确认。');
				return `用户保留了 ${path.displayPath} 的原文。请按以下已确认的正文继续：\n\n${after}`;
			}
			// 隐藏目录（如 .scribe-ai 和配置目录）不在 Obsidian 索引里，vault.create 会返回空；与读取通道一致改走磁盘原子写入。
			const guarded = isSensitiveFile(ctx, current);
			const vaultPath = generic || guarded ? undefined : current.vaultPath;
			const file = vaultPath ? ctx.app.vault.getFileByPath(vaultPath) : null;
			let backup: string | undefined;
			if (!current.stat) {
				if (vaultPath) await ctx.app.vault.create(vaultPath, after);
				else await writeFile(current.absolutePath, after, { flag: 'wx' });
			} else if (file) {
				await ctx.app.vault.process(file, (source) => {
					ctx.signal.throwIfAborted();
					if (file.path !== current.vaultPath || source !== before) throw new Error('文件已变化，请重新读取和确认。');
					annotation?.verify();
					return after;
				});
			} else if (vaultPath) {
				await ctx.app.vault.adapter.process(vaultPath, (source) => {
					ctx.signal.throwIfAborted();
					if (source !== before) throw new Error('文件已变化，请重新读取和确认。');
					annotation?.verify();
					return after;
				});
			} else {
				backup = await replaceDiskFile(ctx, current, before, after, !generic || guarded);
			}
			let annotationReceipt = '';
			if (annotation) {
				try {
					annotationReceipt = await annotation.commit(after) ? '批注已处理，替换位置已保存。' : '正文已改，批注位置或内容需重新核对，处理状态未登记。';
				} catch { annotationReceipt = '正文已改，批注状态写盘失败。请复核批注，勿重复编辑正文。'; }
			}
			ctx.readFiles.set(current.absolutePath, fileFingerprint(after));
			const content = `${before === undefined ? '已创建' : '已更新'} ${path.displayPath}。`
				+ (!revised && ctx.toolName === 'Write' ? '\n已保存本次提交的内容。按原要求核对交付范围，无需重复写入。' : '')
				+ (!revised && ctx.toolName === 'Edit' ? '\n应用已核对改动前的版本并提交准确替换，其余内容按原样保留。' : '')
				+ (annotationReceipt ? '\n' + annotationReceipt : '')
				+ (backup ? `\n改动前的版本已备份到 ${backup}。` : '')
				+ (revised ? `\n用户在审批时修改了拟稿。请按以下实际保存的正文继续：\n\n${after}` : '');
			const noteChange = vaultPath && !guarded ? captureNoteChange(vaultPath, before, after) : undefined;
			// 没记全文就要说明原因；敏感文件按约定只留元数据。
			const omittedReason = noteChange && !('omitted' in noteChange) ? undefined
				: guarded ? '敏感文件只记元数据，不记内容。'
				: generic ? '文件变更回执仅保存元数据。' : !vaultPath ? '库外或非库内文件只记元数据，不记内容。'
				: noteChange && 'omitted' in noteChange ? '前后全文超过快照上限。'
				: '非库内 Markdown 文件只记元数据，不记内容。';
			await ctx.recordFileChange?.({ path: current.displayPath, ...(generic && { absolutePath: current.absolutePath }), operation: before === undefined ? 'created' : 'modified', change: noteChange, backup,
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
	keepBackup = true,
): Promise<string | undefined> {
	const staging = await mkdtemp(join(dirname(path.absolutePath), '.scribe-ai-'));
	try {
		const temp = join(staging, 'content');
		await writeFile(temp, after, { mode: 0o600 });
		await chmod(temp, (path.stat?.mode ?? 0o600) & 0o777);
		// 受保护位置在提交前自动留存当前字节，模型不必先单独备份。
		const backup = keepBackup ? (await saveFileBackup(ctx, path)).backup : undefined;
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

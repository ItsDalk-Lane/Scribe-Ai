import { confirmNoteEvidence, hasNoteEvidence } from './noteEvidence';
import { readNoteSource } from './noteSources';
import { dialogAttachmentLabel, dialogAttachmentList } from '../orchestration/context/dialogAttachments';
import type { PreparedTool, ToolContext, ToolDefinition, ToolModule } from '../types';
import { lineWindow } from './support/lineWindow';
import { cacheLineBatches } from './support/cacheLines';
import { isSensitiveFile } from './support/fileBackups';
import { fileFingerprint, fileToolInput, readToolFile, requiredText, TEXT_LINE_BREAK } from './support/fileAccess';
import { isImageFile, readCachedImage, readImageFile } from './support/imageData';
import { assertReadAccess, authorizedLineRange, recheckToolPath, resolveToolPath } from './support/pathUtils';
import { publicImageUrl, readRemoteImage } from './support/remoteImage';

const MAX_READ_RESULT_CHARS = 100_000;
const lineBudget = (path: string) => Math.max(0, MAX_READ_RESULT_CHARS - path.length - 240);

const nonFileSource = /^(?:https?:|note-source:|attachment-report:)/iu;

function isTextReference(ctx: ToolContext, file: string, requested: string) {
	const attachments = ctx.dialogAttachments?.entries;
	if (attachments && (attachments.has(file) || (file !== requested && attachments.has(requested)))) return false;
	const refs = ctx.task.request.refs;
	for (let i = 0; i < refs.length; i++) {
		const ref = refs[i]!;
		if (ref.pastedImage && (ref.path === file || ref.path === requested)) return false;
	}
	return true;
}

export function programTextAllowed(ctx: ToolContext, file: string, requested = file) {
	return !isImageFile(file) && !nonFileSource.test(file) && isTextReference(ctx, file, requested);
}

export const readTool = {
	name: 'Read',
	description: '按行号读 UTF-8 文本或批注，也可读 PNG/JPEG/GIF/WebP 与公开 HTTP(S) 图片。路径相对库根，库外可能需批准。笔记本无单元编号时用 cell-N。只读字段提取后，无范围复核可复用同版字段；按行读正文。',
	inputSchema: {
		type: 'object',
		properties: {
			file_path: { type: 'string' },
			annotations_only: { type: 'boolean' },
			offset: { type: 'integer', minimum: 0, description: '起始行号，0 或 1 均从首行起。' },
			limit: { type: 'integer', minimum: 1, description: '行数。' },
		},
		required: ['file_path'],
		additionalProperties: false,
	},
	isReadOnly: true,
	concurrentSafe: true,
	maxResultSizeChars: MAX_READ_RESULT_CHARS,
	async prepare(input: unknown, ctx: ToolContext, localReadOnly = false): Promise<PreparedTool> {
		const args = fileToolInput(input, ['file_path', 'offset', 'limit', 'annotations_only']);
		const file = requiredText(args, 'file_path');
		if (ctx.programmaticRead && (args.annotations_only || !programTextAllowed(ctx, file))) {
			throw new Error('程序化取证只读取获准的本地文本文件。');
		}
		const offset = positiveInteger(args.offset, 'offset', 0) ?? 1;
		const limit = positiveInteger(args.limit, 'limit', 1);
		if (args.annotations_only !== undefined && typeof args.annotations_only !== 'boolean') throw new Error('annotations_only 必须是布尔值。');
		if (args.annotations_only) {
			if (!ctx.readNoteAnnotations || !/\.md$/iu.test(file)) throw new Error('本次任务没有可读取的笔记批注。');
			const target = await resolveToolPath(ctx, file, 'read');
			return { async run() {
				const current = await recheckToolPath(ctx, target, 'read');
				if (!current.vaultPath || current.stat?.nlink !== 1 || isSensitiveFile(ctx, current)) throw new Error('当前路径无法读取批注。');
				const content = await readToolFile(ctx, current);
				const range = authorizedLineRange(ctx, current);
				const block = await ctx.readNoteAnnotations!(current.vaultPath, content, range);
				assertReadAccess(ctx, current, range?.[0] ?? 1, range?.[1]);
				const rows = block?.split('\n').slice(1) ?? [];
				const start = Math.max(1, offset), end = start + Math.min(limit ?? 10, 50) - 1;
				return (await formatLines(current.vaultPath + '（共 ' + rows.length + ' 条批注）', rows, start, end)).content;
			} };
		}
		if (file === 'note-source:list' || /^note-source:[a-f0-9]{64}$/u.test(file)) {
			return { run: () => readNoteSource(ctx, file, args.offset === undefined ? undefined : offset, limit) };
		}
		const history = ctx.dialogAttachments;
		if (history && file === dialogAttachmentList) {
			const start = Math.max(1, offset);
			const page = [...history.entries].slice(start - 1, start - 1 + Math.min(limit ?? 25, 25));
			return { run: () => JSON.stringify({
				attachments: page.map(([id, ref]) => ({ id, file: dialogAttachmentLabel(ref), ...(ref.lines && { lines: ref.lines }) })),
				...(start - 1 + page.length < history.entries.size && { nextOffset: start + page.length }),
			}) };
		}
		const historical = history?.entries.get(file);
		if (history && historical) {
			// Only the serial execution path may open or send old attachments.
			if (localReadOnly) throw new Error('历史附件需要单独读取。');
			return { async run(): Promise<Awaited<ReturnType<PreparedTool['run']>>> {
				const scope = await history.open(historical, ctx.signal);
				const report = await history.analyze?.(scope, historical);
				if (report !== undefined) return (await formatLines(file, report.split(TEXT_LINE_BREAK), Math.max(1, offset),
					limit === undefined ? Infinity : Math.max(1, offset) + limit - 1)).content;
				const prepared = await readTool.prepare({ ...args, file_path: historical.path }, { ...ctx, ...scope, dialogAttachments: undefined });
				return prepared.run();
			} };
		}
		if (/^attachment-report:\d+$/u.test(file)) {
			return { async run() {
				ctx.signal.throwIfAborted();
				const report = ctx.attachmentReports?.get(file);
				if (report === undefined || ctx.task.request.intent || !ctx.permissions.canSendOutbound()) throw new Error('本次任务没有这份附件解析报告。');
				const start = Math.max(1, offset);
				return (await formatLines(file, report.split(TEXT_LINE_BREAK), start, limit === undefined ? Infinity : start + limit - 1)).content;
			} };
		}
		if (ctx.task.request.refs.some((ref) => ref.pastedImage && !ref.lines && ref.path === file)) {
			if (args.offset !== undefined || args.limit !== undefined) throw new Error('读取图片时不要指定行号。');
			return { run: async () => ({ content: '已读取任务附带的截图。', images: [await readCachedImage(ctx.vaultRoot ?? ctx.cwd, file, ctx.signal)] }) };
		}
		if (/^https?:\/\//iu.test(file)) {
			const { permissions, signal } = ctx;
			if (!permissions.executionMode || !permissions.canSendOutbound()) throw new Error('当前任务不允许通过工具下载网络图片。');
			if (args.offset !== undefined || args.limit !== undefined) throw new Error('读取图片时不要指定行号。');
			const url = publicImageUrl(file);
			return {
				...(permissions.executionMode === 'full-access' ? { independent: true as const } : {
					approval: { kind: 'web-image' as const, title: '读取网络图片', target: url.href,
						reason: '会向此网站请求图片，并将图片内容交给当前模型。' },
				}),
				async run() {
					if (!permissions.canSendOutbound()) throw new Error('当前任务不允许下载网络图片。');
					return { content: `已读取网络图片：${url.origin}`, images: [await readRemoteImage(url, signal, true, undefined, ctx.diagnosticOwner ?? ctx.task.request.conversationId)] };
				},
			};
		}
		const target = await resolveToolPath(ctx, file, 'read', { requestApproval: !localReadOnly && !ctx.programmaticRead, readCache: !localReadOnly && !ctx.programmaticRead });
		const image = !ctx.programmaticRead && isImageFile(file);
		return {
			parallelReadKey: localReadOnly && target.stat?.isFile() && target.stat.nlink === 1 && target.stat.ino > 0
				&& target.vaultPath?.toLowerCase().endsWith('.md') ? `${target.stat.dev}/${target.stat.ino}` : undefined,
			approval: target.requiresApproval ? {
				kind: 'access', ...(ctx.task.request.workspace?.mode === 'directory' && { workspace: ctx.cwd }), title: ctx.task.request.workspace?.mode === 'directory' ? '读取工作区外文件' : '读取库外文件', target: target.absolutePath,
				reason: ctx.task.request.workspace?.mode === 'directory' ? '读取工作区外的文件并将所请求内容交给当前模型。'
					: image ? '读取整张库外图片并将其交给当前模型。'
					: `读取库外文件，从第 ${Math.max(offset, 1)} 行开始${limit === undefined ? '。' : `，最多读取 ${limit} 行。`}`,
			} : undefined,
			async run() {
				// 程序化读取只接受准备时已授权的本地文本。加载目录规则后再核对身份，
				// 避免以等待前的版本命中旧正文。独立读取仍先核对审批目标。
				if (ctx.programmaticRead && ctx.projectRules) await ctx.projectRules.include(target.absolutePath);
				let path = await recheckToolPath(ctx, target, 'read');
				let programSource;
				if (ctx.programmaticRead) {
					// 名字的格式不随读取改变。别名需另查实际路径，两者的附件身份都可能变化。
					if (!programTextAllowed(ctx, path.displayPath, file)) {
						throw new Error('程序化取证只读取获准的本地文本文件。');
					}
					programSource = await (ctx.readProgramFile ?? readToolFile)(ctx, path);
					if (!isTextReference(ctx, path.displayPath, file)) throw new Error('文件不再允许按文本读取。');
				} else if (!path.cacheOutput && ctx.projectRules) {
					await ctx.projectRules.include(path.absolutePath);
					if (ctx.allowEvidenceConfirmation && args.offset === undefined && args.limit === undefined && hasNoteEvidence(ctx.task, file)) {
						path = await recheckToolPath(ctx, path, 'read');
					}
				}
				const selection = authorizedLineRange(ctx, path);
				if (ctx.allowEvidenceConfirmation && args.offset === undefined && args.limit === undefined && !selection && !path.requiresApproval
					&& path.vaultPath === file && path.stat && !isSensitiveFile(ctx, path)) {
					const confirmed = confirmNoteEvidence(ctx.task, file, path.stat);
					if (confirmed) {
						assertReadAccess(ctx, path, 1);
						return confirmed;
					}
				}
				if (image) {
					if (selection || args.offset !== undefined || args.limit !== undefined) throw new Error('读取图片需要整份文件的授权，请勿指定行号。');
					const data = await readImageFile(path, ctx.signal);
					assertReadAccess(ctx, path, 1);
					return { content: `已读取图片：${path.displayPath}`, images: [data] };
				}
				const requestedStart = Math.max(offset, 1);
				const start = Math.max(requestedStart, selection?.[0] ?? 1);
				const end = Math.min(selection?.[1] ?? Infinity, limit === undefined ? Infinity : requestedStart + limit - 1);
				if (path.cacheOutput) {
					if (!path.stat?.size) return `${path.displayPath}（空文件）`;
					return (await formatLines(path.displayPath, cacheLineBatches(ctx, path, MAX_READ_RESULT_CHARS), start, end)).content;
				}
				const source = programSource ?? await readToolFile(ctx, path);
				const content = typeof source === 'string' ? source : source.text;
				// 只读脚本的内部页由独立的版本与原文行回执核验，不会交给编辑工具作为整文件读取凭据。
				ctx.programmaticSource?.(path, [start, end], file);
				const internalPage = ctx.programmaticRead && ctx.readProgramFile && ctx.programmaticReadPage;
				const fingerprint = selection || internalPage ? undefined : fileFingerprint(content);
				const withPage = (text: string, start: number, end: number, lineCount: number) => fingerprint
					? { content: text, fileRead: { path: path.absolutePath, fingerprint, start, end, lineCount } }
					: text;
				const confirmRead = () => {
					if (!ctx.programmaticSource) assertReadAccess(ctx, path, selection ? start : 1, selection ? end : undefined);
					if (fingerprint) ctx.readFiles.set(path.absolutePath, fingerprint);
				};
				if (!content) {
					confirmRead();
					ctx.programmaticReadPage?.({ path: path.displayPath, lines: new Map(), complete: true });
					return withPage(`${path.displayPath}（空文件）`, 0, 0, 0);
				}
				const cursor = typeof source !== 'string' ? source : fingerprint ? ctx.readCursor : undefined;
				const { lines, lineCount } = lineWindow(content, start, end, lineBudget(path.displayPath), cursor, fingerprint);
				const result = await formatLines(path.displayPath, lines, start, end, start - 1);
				confirmRead();
				if (ctx.programmaticReadPage) {
					const delivered = new Map<number, string>();
					// 只从实际交付的页面取引用，避免短行切片把已经淘汰的整份原文留到脚本结束。
					let at = result.bodyOffset ?? 0;
					for (let line = start; line <= result.lastComplete; line++) {
						at += String(line).length + 1;
						const end = at + lines[line - start]!.length;
						delivered.set(line, result.content.slice(at, end));
						at = end + 1;
					}
					ctx.programmaticReadPage({ path: path.displayPath, lines: delivered,
						complete: !result.partial && result.nextOffset === undefined,
						nextOffset: result.nextOffset, partial: result.partial });
				}
				return result.lastComplete < start ? result.content
					: withPage(result.content, start - 1, result.lastComplete, lineCount!);
			},
		};
	},
} satisfies ToolDefinition;

export const readTools: ToolModule = () => [readTool];

async function formatLines(path: string, batches: string[] | AsyncIterable<string[]>, start: number, end: number, consumed = 0) {
	// 末行确定后原位补标题。计数只包含实际交付的行。
	const result: string[] = [''];
	let remaining = lineBudget(path);
	let clippedLine = false;
	let more = false;
	function append(batch: string[]) {
		for (let i = Math.max(0, start - 1 - consumed); i < batch.length && consumed + i < end; i++) {
			const prefix = `${consumed + i + 1}\t`;
			const line = batch[i]!;
			const chars = prefix.length + line.length + 1;
			if (chars > remaining) {
				if (result.length > 1) { more = true; return false; }
				result.push(prefix + line.slice(0, Math.max(0, remaining - prefix.length)));
				clippedLine = true;
				remaining = 0;
			} else {
				result.push(prefix + line);
				remaining -= chars;
			}
		}
		consumed += batch.length;
		return consumed < end;
	}
	// 普通文件和报告已在内存中。只有分块的缓存输出需要等待下一批并在够用时关闭读取。
	if (Array.isArray(batches)) append(batches);
	else {
		for await (const batch of batches) {
			if (!append(batch)) break;
		}
	}
	const count = result.length - 1;
	const last = start + count - 1;
	if (!count) return { content: `${path}（指定范围内没有可读取的行）`, lastComplete: last };
	result[0] = `${path}（第 ${start}–${last} 行）`;
	if (clippedLine) result.push(`第 ${start} 行过长，内容已截断。`);
	if (more) result.push(`还有未显示的内容，可用 offset=${last + 1} 继续读取。`);
	return {
		content: result.join('\n'),
		bodyOffset: result[0].length + 1,
		lastComplete: clippedLine ? last - 1 : last,
		nextOffset: more ? last + 1 : undefined,
		partial: clippedLine ? true as const : undefined,
	};
}

function positiveInteger(value: unknown, name: string, minimum: number): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
		throw new Error(`参数 ${name} 必须是大于或等于 ${minimum} 的整数。`);
	}
	return value;
}

import { residentPath } from '../orchestration/memoryV2/resident';
import { confirmNoteEvidence, hasNoteEvidence } from './noteEvidence';
import { readNoteSource } from './noteSources';
import { dialogAttachmentLabel, dialogAttachmentList } from '../orchestration/context/dialogAttachments';
import type { ToolBehaviorHint, ToolContext, ToolImpact, ToolModule } from '../types';
import { defineTool, objectSchema, omitUnsetOptions, type InferSchema, type ToolOperation } from './defineTool';
import { readResultSchema, renderRead, type ReadResult } from './support/fileToolResults';
import { lineWindow } from './support/lineWindow';
import { cacheLineBatches } from './support/cacheLines';
import { isSensitiveFile } from './support/fileBackups';
import { fileFieldError, fileFingerprint, readToolFile, TEXT_LINE_BREAK } from './support/fileAccess';
import { nonEmptyText } from './support/toolInput';
import { isImageFile, readCachedImage, readImageFile } from './support/imageData';
import { assertReadAccess, authorizedLineRange, recheckToolPath, resolveToolPath } from './support/pathUtils';
import { checkOutbound } from './toolErrors';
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

const readStaticEffects: readonly ToolImpact[] = ['file-read', 'history-read', 'outside-vault', 'network'];
const readInput = objectSchema({
	file_path: { type: 'string' },
	annotations_only: { type: 'boolean' },
	offset: { type: 'integer', minimum: 0, description: 'First line (0=1).' },
	limit: { type: 'integer', minimum: 1 },
}, ['file_path']);
type ReadInput = InferSchema<typeof readInput>;

function classifyRead(args: ReadInput, ctx: Pick<ToolContext, 'task' | 'dialogAttachments'>): ToolBehaviorHint | undefined {
	const file = nonEmptyText(args.file_path, 'file_path');
	if (file === residentPath) return {parallel:false,effects:['history-read']};
	if (args.annotations_only) return { parallel: false, effects: ['file-read'] };
	if (file === 'note-source:list' || /^note-source:[a-f0-9]{64}$/u.test(file) || /^attachment-report:\d+$/u.test(file)
		|| (ctx.dialogAttachments && file === dialogAttachmentList)) return { parallel: false, effects: ['history-read'] };
	if (ctx.dialogAttachments?.entries.has(file)) {
		// 历史附件可能需要再次打开或送去解析，留给串行路径核定。
		return { parallel: false, effects: readStaticEffects };
	}
	if (ctx.task.request.refs.some(ref => ref.pastedImage && !ref.lines && ref.path === file)) {
		return { parallel: false, effects: ['file-read'] };
	}
	if (/^https?:\/\//iu.test(file)) return { parallel: false, effects: ['network'] };
	return { parallel: !isImageFile(file), effects: ['file-read', 'outside-vault'], requireResourceKey: true };
}

export const readTool = defineTool({
	name: 'Read',
	description: 'Read UTF-8 lines, annotations or PNG/JPEG/GIF/WebP (local or public HTTP/S). Paths start at vault root. Outside access may need approval. Use cell-N for cells without IDs. Specify lines to bypass cached extracts.',
	inputSchema: readInput,
	asyncPreparation: true,
	fieldError: fileFieldError,
	outputSchema: readResultSchema,
	adaptLegacyInput: omitUnsetOptions,
	isReadOnly: true,
	concurrentSafe: true,
	effects: readStaticEffects,
	classify: classifyRead,
	maxResultSizeChars: MAX_READ_RESULT_CHARS,
	prepare: prepareRead,
	prepareConcurrent: (args, ctx) => prepareRead(args, ctx, true),
	render: renderRead,
});

export const readTools: ToolModule = () => [readTool];

async function prepareRead(args: ReadInput, ctx: ToolContext, localReadOnly = false): Promise<ToolOperation<ReadResult>> {
	const file = nonEmptyText(args.file_path, 'file_path');
	if (ctx.programmaticRead && (args.annotations_only || !programTextAllowed(ctx, file))) {
		throw new Error('Programmatic collection reads authorized local text files only.');
	}
	const { offset = 1, limit } = args;
	if (!Number.isSafeInteger(offset)) throw new Error(fileFieldError('offset'));
	if (limit !== undefined && !Number.isSafeInteger(limit)) throw new Error(fileFieldError('limit'));
	if (file === residentPath) {
		const memory=ctx.memoryV2;
		if(offset<0 || (limit!==undefined && limit<1) || !memory || !ctx.memoryV2Access?.query || ctx.task.request.memoryV2Disabled || args.file_path!==residentPath
			|| args.annotations_only!==undefined || ctx.programmaticRead || localReadOnly
			|| (ctx.toolScope && !ctx.toolScope.direct.has('Read'))) throw new Error('当前任务不能续读记忆。');
		return {resourceKeys:['memory:resident-view'],effects:['history-read'],async run(){
			ctx.signal.throwIfAborted();
			return memory.service.residentPage(memory.context,{offset,limit,instruction:ctx.task.request.instruction,
				steeringTexts:ctx.memoryV2Access?.steeringTexts,grant:ctx.task.request.memoryV2Grant});
		}};
	}
	if (args.annotations_only) {
		if (!ctx.readNoteAnnotations) throw new Error('No readable note annotations for this task.');
		const target = await resolveToolPath(ctx, file, 'read');
		return { async run() {
			const current = await recheckToolPath(ctx, target, 'read');
			if (!current.vaultPath || current.stat?.nlink !== 1 || isSensitiveFile(ctx, current)) throw new Error('Cannot read annotations at this path.');
			const content = await readToolFile(ctx, current);
			const range = authorizedLineRange(ctx, current);
			const block = await ctx.readNoteAnnotations!(current.vaultPath, content, range);
			assertReadAccess(ctx, current, range?.[0] ?? 1, range?.[1]);
			const rows = block?.split('\n').slice(1) ?? [];
			const start = Math.max(1, offset), end = start + Math.min(limit ?? 10, 50) - 1;
			return (await formatLines(current.vaultPath + '  (annotations: ' + rows.length + ')', rows, start, end)).content;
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
		if (localReadOnly) throw new Error('Read historical attachments separately.');
		return { async run(): Promise<ReadResult> {
			const scope = await history.open(historical, ctx.signal);
			const report = await history.analyze?.(scope, historical);
			if (report !== undefined) return (await formatLines(file, report.split(TEXT_LINE_BREAK), Math.max(1, offset),
				limit === undefined ? Infinity : Math.max(1, offset) + limit - 1)).content;
			const prepared = await prepareRead({ ...args, file_path: historical.path }, { ...ctx, ...scope, dialogAttachments: undefined });
			return prepared.run();
		} };
	}
	if (/^attachment-report:\d+$/u.test(file)) {
		return { async run() {
			ctx.signal.throwIfAborted();
			const report = ctx.attachmentReports?.get(file);
			if (report === undefined || ctx.task.request.intent || !ctx.permissions.canSendOutbound()) throw new Error('No such attachment analysis report for this task.');
			const start = Math.max(1, offset);
			return (await formatLines(file, report.split(TEXT_LINE_BREAK), start, limit === undefined ? Infinity : start + limit - 1)).content;
		} };
	}
	if (ctx.task.request.refs.some((ref) => ref.pastedImage && !ref.lines && ref.path === file)) {
		if (args.offset !== undefined || args.limit !== undefined) throw new Error('Omit line numbers when reading images.');
		return { run: async () => ({ kind: 'image', content: 'Read the screenshot attached to the task.',
			image: await readCachedImage(ctx.vaultRoot ?? ctx.cwd, file, ctx.signal), source: { kind: 'cache', path: file } }) };
	}
	if (/^https?:\/\//iu.test(file)) {
		const { permissions, signal } = ctx;
		if (!permissions.executionMode || !permissions.canSendOutbound()) throw new Error('This task cannot download remote images using tools.');
		if (args.offset !== undefined || args.limit !== undefined) throw new Error('Omit line numbers when reading images.');
		const url = publicImageUrl(file);
		return {
			...(permissions.executionMode === 'full-access' ? { independent: true as const } : {
				approval: { kind: 'web-image' as const, title: 'Read remote image', target: url.href,
					reason: 'Request the image from this site and send it to the current model.' },
			}),
			async run() {
				if (!permissions.canSendOutbound()) throw new Error('This task cannot download remote images.');
				return { kind: 'image', content: `Read remote image: ${url.origin}`, image: await readRemoteImage(url, signal, true, undefined, ctx.diagnosticOwner ?? ctx.task.request.conversationId, () => checkOutbound(ctx)), source: { kind: 'url', path: url.href } };
			},
		};
	}
	const target = await resolveToolPath(ctx, file, 'read', { requestApproval: !localReadOnly && !ctx.programmaticRead, readCache: !localReadOnly && !ctx.programmaticRead });
	const image = !ctx.programmaticRead && isImageFile(file);
	// 程序化读取仅交付本地文本。常见的非 Markdown 数据文件也能用设备号和文件号排除同一资源。
	const textPath = target.vaultPath && (target.vaultPath.toLowerCase().endsWith('.md')
		|| (ctx.programmaticRead && /\.(?:txt|csv|tsv|jsonl?|ndjson|log|ya?ml|xml|toml)$/iu.test(target.vaultPath)
			&& programTextAllowed(ctx, target.displayPath, file) && !isSensitiveFile(ctx, target)));
	const readKey = !target.cacheOutput && !target.requiresApproval && target.stat?.isFile() && target.stat.nlink === 1
		&& target.stat.ino > 0 && textPath ? `${target.stat.dev}/${target.stat.ino}` : undefined;
	return {
		resourceKeys: readKey ? [`file:${readKey}`] : undefined,
		effects: target.vaultPath === undefined || target.requiresApproval ? ['file-read', 'outside-vault'] : ['file-read'],
		approval: target.requiresApproval ? {
			kind: 'access', ...(ctx.task.request.workspace?.mode === 'directory' && { workspace: ctx.cwd }), title: ctx.task.request.workspace?.mode === 'directory' ? 'Read file outside workspace' : 'Read file outside vault', target: target.absolutePath,
			reason: ctx.task.request.workspace?.mode === 'directory' ? 'Read the file outside the workspace and send requested content to the current model.'
				: image ? 'Read the entire image outside the vault and send it to the current model.'
				: `Read the file outside the vault from line ${Math.max(offset, 1)}${limit === undefined ? '.' : `, up to ${limit} lines.`}`,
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
					throw new Error('Programmatic collection reads authorized local text files only.');
				}
				programSource = await (ctx.readProgramFile ?? readToolFile)(ctx, path);
				if (!isTextReference(ctx, path.displayPath, file)) throw new Error('File is no longer readable as text.');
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
				if (selection || args.offset !== undefined || args.limit !== undefined) throw new Error('Reading an image requires access to the whole file. Omit line numbers.');
				const data = await readImageFile(path, ctx.signal);
				assertReadAccess(ctx, path, 1);
				return { kind: 'image', content: `Read image: ${path.displayPath}`, image: data,
					source: { kind: 'file', path: file, resolved: path.vaultPath ?? path.absolutePath } };
			}
			const requestedStart = Math.max(offset, 1);
			const start = Math.max(requestedStart, selection?.[0] ?? 1);
			const end = Math.min(selection?.[1] ?? Infinity, limit === undefined ? Infinity : requestedStart + limit - 1);
			if (path.cacheOutput) {
				if (!path.stat?.size) return `${path.displayPath} (empty file)`;
				return (await formatLines(path.displayPath, cacheLineBatches(ctx, path, MAX_READ_RESULT_CHARS), start, end)).content;
			}
			const source = programSource ?? await readToolFile(ctx, path);
			const content = typeof source === 'string' ? source : source.text;
			// 只读脚本的内部页由独立的版本与原文行回执核验，不会交给编辑工具作为整文件读取凭据。
			ctx.programmaticSource?.(path, [start, end], file);
			const internalPage = ctx.programmaticRead && ctx.readProgramFile && ctx.programmaticReadPage;
			const fingerprint = selection || internalPage ? undefined : fileFingerprint(content);
			const withPage = (text: string, start: number, end: number, lineCount: number): ReadResult => fingerprint
				? { kind: 'page', content: text, range: { path: path.absolutePath, fingerprint, start, end, lineCount } }
				: text;
			const confirmRead = () => {
				if (!ctx.programmaticSource) assertReadAccess(ctx, path, selection ? start : 1, selection ? end : undefined);
				if (fingerprint) ctx.readFiles.set(path.absolutePath, fingerprint);
			};
			if (!content) {
				confirmRead();
				ctx.programmaticReadPage?.({ path: path.displayPath, lines: new Map(), complete: true });
				return withPage(`${path.displayPath} (empty file)`, 0, 0, 0);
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
}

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
	if (!count) return { content: `${path} (no readable lines in range)`, lastComplete: last };
	result[0] = `${path} (lines ${start}–${last})`;
	if (clippedLine) result.push(`Line ${start} is too long and was truncated.`);
	if (more) result.push(`More content available. Continue with offset=${last + 1}.`);
	return {
		content: result.join('\n'),
		bodyOffset: result[0].length + 1,
		lastComplete: clippedLine ? last - 1 : last,
		nextOffset: more ? last + 1 : undefined,
		partial: clippedLine ? true as const : undefined,
	};
}

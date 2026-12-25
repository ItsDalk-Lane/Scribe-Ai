import { Buffer } from 'node:buffer';
import { sensitiveFilePath } from '../../filePrivacy';
import type { App } from 'obsidian';
import type { FileReadPage, NoteRef, RunContext } from '../../types';
import { fileFingerprint, readToolFile, TEXT_LINE_BREAK } from '../../tools/support/fileAccess';
import { isSensitiveFile } from '../../tools/support/fileBackups';
import { authorizedLineRange, fileVersion, normalizeVaultRelativePath, recheckToolPath, resolveToolPath, type ResolvedToolPath } from '../../tools/support/pathUtils';
import { SkillAccessChangedError } from '../../skills/mentions';
import type { PromptSection } from './promptXml';
import { calculationContract, calculationPurpose, literalDataFolder } from '../../runtime/calculationReply';
import { explicitWritingTargets } from '../../runtime/noteTargets';
import { nestedArrayHint } from '../../tools/support/calculationCapabilities';
import { observedScale } from '../../tools/support/calculationScale';
import { describeData, parseData } from '../../tools/support/structuredData';
import { programTextAllowed } from '../../tools/readTools';
import { cacheProgramInput } from '../../tools/programmaticRead';

const maxNoteBytes = 8 * 1024;
export const maxSelectedNoteBytes = 16 * 1024;

export interface SelectedNote {
	path: string;
	section: PromptSection;
	/** 紧接在笔记原文之后的批注段落，独立成段，不改动原文那一段 */
	annotations?: PromptSection;
	annotationCount?: number;
	page?: FileReadPage;
	beforeSend(this: void): Promise<void>;
	/** 已交付内容的版本：整份笔记的内容指纹与实际附带的行选区，供之后的请求按版本复核回放。 */
	version?: { fingerprint: string; lines?: [number, number]; annotations?: string };
	/** 数据样本依据的文件及内容指纹。 */
	sources?: { path: string; fingerprint: string }[];
}

// 明确全目录的计算有时也会限定哪些记录参与结果。只有能确定是记录条件时才展示结构。
// 文件范围、引用路径、访问动作和含糊的排除指令一律保守处理。
function limitsInputs(instruction: string) {
	if (!/排除|禁止/u.test(instruction)) return false;
	if (!calculationContract(instruction)) return true;
	return instruction.split(/[，。；！？,;!?\n]/u).some(part => {
		if (!/排除|禁止/u.test(part)) return false;
		if (/文件|目录|路径|附件|笔记|文档|日志|资料|表格|原文|权限|隐私|私密|敏感|保密|隐藏|[./\\“”「」"'`[\]]|读|查|看|传|发|访问|披露|打开|处理|扫描|解析|提取|展示|显示|加载|操作|工具|脚本|执行|调用|\b(?:files?|folders?|path|read|send|access|run_code)\b/iu.test(part)) return true;
		const pieces = part.trim().split(/排除|禁止/u);
		if (pieces.length !== 2 || part.length > 160) return true;
		const [subject, predicate] = pieces;
		if (part.includes('排除')) {
			// 带条件的对象作主语，或明确限定行、记录和字段。前置的无类型排除项有歧义。
			return !(subject && /.+的.+/u.test(subject) && /^(?:$|并|且|后|再|同时)/u.test(predicate!))
				&& !/(?:记录|字段|数据行|条目|空值|异常值|重复项)$/u.test(predicate!);
		}
		// 关系约束引用数据内的字段或记录。直接禁止某种格式、列名或未指明对象仍然阻止预览。
		return !/^[\p{Script=Han}]{1,8}\s*(?:字段|列|行|记录|数据|\b(?:csv|tsv|jsonl?|ndjson)\b)\s*.+的.+$/iu.test(predicate!);
	});
}

export function selectedFolder(request: RunContext['task']['request']) {
	const { instruction, refs } = request;
	const scope = instruction.replace(/忽略(?:大小写|空格|空白|下划线|连字符)(?:[、和及与](?:大小写|空格|空白|下划线|连字符))*(?=[。；！\n]|$)/gu, '');
	if (limitsInputs(instruction) || /除了|不(?:要|许|能|得|允许|可)?(?:读|打开|发|传|访问|查看|包含)|无需读|忽略|跳过文件|仅文件名|仅限|只看|只处理|只读(?:取)?[^，。\s]|本地处理|文件名(?:列表|即可)|\b(?:exclude|except|ignore|skip files|filenames only|local only|never|without|do not|don't)\b/iu.test(scope)) return;
	if (!refs.length) return literalDataFolder(instruction);
	const ref = refs.length === 1 ? refs[0] : undefined;
	if (ref?.kind === 'folder' && !ref.addedExternal && !ref.lines
		&& /(?:全部|所有|整个|全量|\b(?:all|every|entire)\b)/iu.test(instruction)) return ref.path;
	return undefined;
}

// 只检查索引中的直接子文件，目录和样本都必须能在当前运行模式下直接读取。
async function dataReferences(ctx: RunContext, app: App): Promise<{ refs: NoteRef[]; folder?: ResolvedToolPath; sampled?: boolean }> {
	const { refs } = ctx.task.request;
	const path = selectedFolder(ctx.task.request);
	if (!path || path !== normalizeVaultRelativePath(path) || path.split('/').some(part => part.startsWith('.'))) return { refs: refs.slice(0, 8), sampled: refs.length > 8 };
	try {
		const local = { ...ctx, app };
		const target = await resolveToolPath(local, path, 'read');
		if (target.vaultPath !== path || !target.stat?.isDirectory() || target.requiresApproval || isSensitiveFile(local, target)) return { refs: [] };
		const children = app.vault.getFolderByPath(path)?.children ?? [];
		if (/排除|禁止/u.test(ctx.task.request.instruction) && children.some(child => {
			if (child.path.slice(0, child.path.lastIndexOf('/')) !== path) return false;
			const name = child.path.slice(path.length + 1).replace(/\.[^.]+$/u, '');
			return name && ctx.task.request.instruction.includes(name);
		})) return { refs: [] };
		// 预览只读取原有授权范围。先覆盖不同格式，避免同一种格式耗尽样本字节预算。
		const formats = new Set<string>();
		const samples = children.slice(0, 64).filter(file => /\.(?:csv|tsv|jsonl?|ndjson|txt|log|md)$/iu.test(file.path)
			&& file.path.slice(0, file.path.lastIndexOf('/')) === path)
			.map(file => {
				const format = file.path.slice(file.path.lastIndexOf('.')).toLowerCase();
				const rank = Number(formats.has(format));
				formats.add(format);
				return { path: file.path, rank };
			}).sort((a, b) => a.rank - b.rank).slice(0, 8);
		return { refs: samples.map(({ path }): NoteRef => ({ path })), folder: target, sampled: samples.length < children.length };
	} catch { ctx.signal.throwIfAborted(); return { refs: [] }; }
}

// 只提取字段与类型，由脚本读取实际值。
// 结构不等同于正文、完整读取凭据或统计结果。版本或权限改变时，和正文附件一样阻止发送。
export async function* selectedDataShapes(ctx: RunContext, app: App): AsyncGenerator<SelectedNote> {
	const request = ctx.task.request;
	const instruction = request.instruction;
	if (ctx.sideChat || ctx.delegatedRun || ctx.subagentId || request.conversationSource || request.subagentNotice
		|| request.intent || request.conversationKind === 'dialog' || request.workspace?.mode === 'directory'
		|| /(?:不要|不得|禁止|不允许|不许|无需|不)(?:读取|打开|上传|发出|发送|传出|外发|传输|访问|查看|展示字段)|仅(?:列出)?文件名|仅在本地|本地处理|\b(?:do not|don't|never) (?:read|open|send|upload|share|inspect)|(?:names|metadata|local) only\b/iu.test(instruction)) return;
	const local = { ...ctx, app };
	let bytes = 64 * 1024, room = 2048;
	const seen = new Set<string>();
	const groups = new Map<string, { path: string; table: string; delimiter?: string; hint?: string;
		scale: ReturnType<typeof observedScale>; checks: SelectedNote['beforeSend'][]; rows: number; rejected: number;
		sources: { path: string; fingerprint: string }[] }>();
	const { refs, folder, sampled } = await dataReferences(ctx, app);
	const objective = calculationPurpose(instruction);
	for (const ref of refs) {
		const { path } = ref;
		if (ref.lines || ref.kind === 'folder' || ref.pastedImage || ref.addedExternal || path !== normalizeVaultRelativePath(path)
			|| !(folder || /\.(?:csv|tsv|jsonl?|ndjson|txt|log)$/iu.test(path)) || !programTextAllowed(local, path)) continue;
		try {
			const target = await resolveToolPath(local, path, 'read');
			if (target.vaultPath !== path || target.requiresApproval || target.cacheOutput || isSensitiveFile(local, target)
				|| !target.stat?.isFile() || target.stat.nlink !== 1 || target.stat.size > bytes || authorizedLineRange(local, target)) continue;
			const content = await readToolFile(local, target);
			bytes -= Buffer.byteLength(content);
			if (bytes < 0) break;
			const lines = new Map(content.split(TEXT_LINE_BREAK).map((line, i) => [i + 1, line]));
			if (seen.has(path)) continue;
			const parsed = parseData(path, lines);
			const { format, possibleLayout, firstRecord, uniform } = describeData(parsed, true);
			const key = JSON.stringify({ format, possibleLayout, firstRecord, uniform });
			const group = groups.get(key) ?? { path, table: format, hint: uniform ? nestedArrayHint(format, firstRecord) : undefined,
				scale: observedScale(objective, firstRecord), delimiter: possibleLayout?.delimiter,
				checks: new Array<SelectedNote['beforeSend']>(), rows: 0, rejected: 0, sources: [] };
			group.scale.add(parsed);
			groups.set(key, group);
			seen.add(path);
			group.rows += parsed.rows.length;
			group.rejected += parsed.issues.length;
			const fingerprint = fileFingerprint(content);
			group.sources.push({ path, fingerprint });
			group.checks.push(async () => {
				if (folder) await recheckToolPath(local, folder, 'read');
				const file = await recheckToolPath(local, target, 'read');
				const selected = folder ? selectedFolder(request) === folder.vaultPath : request.refs.some(item => item.path === path
					&& !item.lines && !item.pastedImage && !item.addedExternal && item.kind !== 'folder');
				if (!selected || request.instruction !== instruction || !ctx.permissions.canSendOutbound() || file.stat?.nlink !== 1 || authorizedLineRange(local, file)
					|| !programTextAllowed(local, path) || isSensitiveFile(local, file) || fileFingerprint(await readToolFile(local, file)) !== fingerprint) {
					throw new SkillAccessChangedError('发送前数据附件的范围或内容已变化。');
				}
				const version = fileVersion(file);
				if (version) cacheProgramInput(ctx.readFiles, file.absolutePath, version, content);
			});
		} catch { ctx.signal.throwIfAborted(); }
	}
	// 合并重复结构时保留每个文件的发送前检查，计数只覆盖实际读取且进入本组的文件。
	for (const [shape, group] of groups) {
		// 范围不全时只给出量级。精确的样本数容易被误写成整个输入的断言。
		const partial = sampled || (folder && seen.size < refs.length)
			|| [...groups.values()].some(other => other !== group && other.table === group.table);
		const summary = partial
			? 'Partial preview. Use actual array lengths. ' + (group.rows >= 1000 ? 'Thousands of rows or more. ' : '')
			: 'Checked files: ' + group.checks.length + ', parsed rows: ' + group.rows + ', rejected rows: ' + group.rejected + '. ';
		const shapeText = 'Attached data shape. Preview only. Input array data.tables.' + group.table
			+ '. ' + summary + 'Types for this group only: ' + shape
			+ (group.delimiter ? ' Each row is a raw string. If appropriate use row.split(' + JSON.stringify(group.delimiter) + ').'
				: ' Access fields directly.')
			+ (group.hint && ![...groups.values()].some(other => other.table === group.table && other.hint !== group.hint) ? group.hint : '');
		const detail = partial ? '' : group.scale.describe(groups.size === 1);
		const text = Buffer.byteLength(shapeText + detail) <= room ? shapeText + detail : shapeText;
		const size = Buffer.byteLength(text);
		if (size > room) continue;
		room -= size;
		yield { path: group.path, section: { tag: 'reference-material', text }, sources: group.sources, async beforeSend() {
			for (const check of group.checks) await check();
		} };
	}
}

export async function* selectedNotes(ctx: RunContext, app: App): AsyncGenerator<SelectedNote> {
	const { refs, intent, conversationSource, subagentNotice, instruction, conversationKind } = ctx.task.request;
	if (intent === 'review' || ctx.subagentId || ctx.delegatedRun || conversationSource || subagentNotice) return;
	const toolContext = { ...ctx, app };
	const seen = new Set<string>();
	const prior = !intent && !ctx.sideChat && conversationKind !== 'dialog' ? ctx.promptContext?.previousNotes ?? [] : [];
	const hasSelection = refs.some(({ path, kind }) => kind !== 'folder' && /\.md$/iu.test(path));
	const targets = hasSelection || !prior.length ? undefined : explicitWritingTargets(instruction, ctx.cwd);
	const refersToPrior = targets && !targets.files.size && !targets.folders.size && prior.length === 1 && !/\.md\b/iu.test(instruction)
			&& /(?:这|那|上[一个]|刚才的?)\s*篇?(?:笔记|文档)|\b(?:this|that|the previous) note\b/iu.test(instruction)
			&& /(?:改|编辑|更新|补充|替换|追加|修订|润色|\b(?:edit|update|replace|revise)\b)/iu.test(instruction);
	const previous = new Map(prior.filter(({ path }) => refersToPrior || targets?.files.has(path))
		.map(({ path, fingerprint }) => [path, fingerprint]));
	const reused: NoteRef[] = [...previous.keys()].map((path) => ({ path }));
	for (const ref of [...refs, ...reused]) {
		const { path } = ref;
		const editorText = conversationKind === 'dialog' && ref.editorText && !ref.addedExternal;
		if (ref.kind === 'folder' || ref.pastedImage || path !== normalizeVaultRelativePath(path)
			|| (!editorText && !/\.md$/iu.test(path)) || seen.has(path)) continue;
		if (editorText && sensitiveFilePath(path)) continue;
		seen.add(path);
		try {
			const target = await resolveToolPath(toolContext, path, 'read');
			if (target.vaultPath !== path || isSensitiveFile(toolContext, target)
				|| !target.stat?.isFile() || target.stat.nlink !== 1) continue;
			// 过长的笔记不附原文；带批注时仍要读取，批注段落留在首轮附带。
			const oversized = target.stat.size > maxNoteBytes;
			if (oversized && !ctx.annotations) continue;
			const content = await readToolFile(toolContext, target);
			if (Buffer.byteLength(content) > maxNoteBytes && !ctx.annotations) continue;
			const fingerprint = fileFingerprint(content);
			const range = authorizedLineRange(toolContext, target) ?? ref.lines;
			const recorded = previous.get(path);
			if (recorded && (range || recorded !== fingerprint)) continue;
			const allLines = content ? content.split(TEXT_LINE_BREAK) : [];
			if (allLines.at(-1) === '' && allLines.length > 1) allLines.pop();
			const lines = range && allLines.slice(range[0] - 1, range[1]);
			if (lines && !lines.length) continue;
			const selectedLines: [number, number] | undefined = range && lines ? [range[0], range[0] + lines.length - 1] : undefined;
			const annotations = await ctx.annotations?.(path, content, selectedLines);
			const annotationCount = annotations ? annotations.split('\n').length - 1 : 0;
			const beforeSend = async () => {
				try {
					const current = await recheckToolPath(toolContext, target, 'read');
					if (current.stat?.nlink === 1
						&& JSON.stringify(authorizedLineRange(toolContext, current) ?? ref.lines) === JSON.stringify(range)
						&& fileFingerprint(await readToolFile(toolContext, current)) === fingerprint
						&& (!annotations || await ctx.annotations?.(path, content, selectedLines) === annotations)) return;
				} catch {
					ctx.signal.throwIfAborted();
				}
				throw new SkillAccessChangedError('发送前所选笔记的授权、位置或内容已变化。');
			};
			if (Buffer.byteLength(content) > maxNoteBytes && (!lines || Buffer.byteLength(lines.join('\n')) > maxNoteBytes)) {
				if (annotations) yield { section: { tag: 'selected-material', text: annotations }, path, annotationCount, beforeSend, version: { fingerprint, annotations } };
				continue;
			}
			const body = lines ? lines.join('\n') : content;
			const heading = range && lines
				? `${path} (lines ${range[0]}–${range[0] + lines.length - 1} attached verbatim)`
				: `${path} (full text attached verbatim)`;
			const section: PromptSection = { tag: 'selected-material', text: `${heading}\n${body}`,
				source: { kind: 'file', path, fingerprint: fileFingerprint(body) } };
			const lineCount = allLines.length;
			const page: FileReadPage | undefined = range ? undefined : { path: target.absolutePath, fingerprint, start: 0, end: lineCount, lineCount };
			yield { section, page, path, annotationCount, ...(annotations && { annotations: { tag: 'selected-material', text: annotations } }), beforeSend,
				version: { fingerprint, ...(selectedLines && { lines: selectedLines }) } };
		} catch {
			ctx.signal.throwIfAborted();
		}
	}
}

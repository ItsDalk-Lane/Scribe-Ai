import { createHash } from 'node:crypto';
import type { RunContext, ToolContext } from '../../types';
import { fileFingerprint, readToolFile } from '../../tools/support/fileAccess';
import { isSensitiveFile } from '../../tools/support/fileBackups';
import { authorizedLineRange, fileVersion, resolveToolPath } from '../../tools/support/pathUtils';
import { programTextAllowed } from '../../tools/readTools';
import type { SavedMaterial } from './contextDelivery';
import { fileParseKind, readFileAttachment } from './fileAttachments';
import type { PromptSection } from './promptXml';
import { readPdfAttachment } from './pdfAttachments';
import { openVideoAttachment } from './videoAttachments';

/** 带界面入口的运行上下文：读取笔记正文要经由笔记库。 */
type MaterialContext = RunContext & Pick<ToolContext, 'app'>;

/** 仍按当前权限可读、仍是同一位置的普通文件时，返回它的正文。 */
async function readableText(ctx: MaterialContext, path: string) {
	const target = await resolveToolPath(ctx, path, 'read');
	if (target.vaultPath !== path || isSensitiveFile(ctx, target) || !target.stat?.isFile() || target.stat.nlink !== 1) return undefined;
	return { target, content: await readToolFile(ctx, target) };
}

/** 选中笔记（含行选区与批注）：授权范围、整份内容与批注原文都未变才回放。 */
async function noteUnchanged(ctx: MaterialContext, item: Extract<SavedMaterial, { kind: 'note' }>): Promise<boolean> {
	const read = await readableText(ctx, item.path);
	if (!read || fileFingerprint(read.content) !== item.fingerprint) return false;
	if (JSON.stringify(authorizedLineRange(ctx, read.target) ?? item.lines) !== JSON.stringify(item.lines)) return false;
	if (item.annotations === undefined && item.annotationCount === undefined) return true;
	const current = await ctx.annotations?.(item.path, read.content, item.lines);
	return item.annotations !== undefined ? current === item.annotations
		: (current ? current.split('\n').length - 1 : 0) === item.annotationCount;
}

/** 数据样本：依据的每个文件都仍可读且内容未变。 */
async function sampleUnchanged(ctx: MaterialContext, item: Extract<SavedMaterial, { kind: 'sample' }>): Promise<boolean> {
	if (!item.sources.length) return false;
	for (const source of item.sources) {
		const read = await readableText(ctx, source.path);
		if (!read || read.target.requiresApproval || read.target.cacheOutput || authorizedLineRange(ctx, read.target)
			|| !programTextAllowed(ctx, source.path) || fileFingerprint(read.content) !== source.fingerprint) return false;
	}
	return true;
}

/** 附件的内容指纹，与解析时记录的来源指纹同一算法。 */
async function attachmentFingerprint(ctx: MaterialContext, path: string): Promise<string | undefined> {
	const digest = createHash('sha256');
	const kind = fileParseKind(path);
	if (kind === 'pdf') digest.update((await readPdfAttachment(ctx, path)).bytes);
	else if (kind) digest.update((await readFileAttachment(ctx, path)).bytes);
	else {
		const { file } = await openVideoAttachment(ctx, path, ctx.signal);
		try {
			for await (const chunk of file.createReadStream({ autoClose: false })) digest.update(chunk as Buffer);
		} finally {
			await file.close();
		}
	}
	return digest.digest('hex');
}

/** 附件解析报告：每个来源附件仍授权为完整附件且版本未变。带文件身份时只比对身份，不重新读取整份附件。 */
async function reportUnchanged(ctx: MaterialContext, item: Extract<SavedMaterial, { kind: 'report' }>): Promise<boolean> {
	for (const source of item.sources) {
		const target = await resolveToolPath(ctx, source.path, 'read');
		if (ctx.permissions.readLines?.(target.absolutePath)) return false;
		if (source.version === undefined) {
			if (await attachmentFingerprint(ctx, source.path) !== source.fingerprint) return false;
		} else if (fileVersion(target) !== source.version) return false;
	}
	return true;
}

/** 一次复核的结果：通过复核的条目下标（从 0 起，按交付顺序）与这些条目当初交付的原文。 */
export interface MaterialReplay {
	passed: number[];
	sections: PromptSection[];
}

/**
 * 已交付的附带材料在回放前逐项复核：来源仍可读、位置与内容版本未变。
 * 任何一项不成立就跳过该项，不把变化后的内容放进旧位置；通过的项原样回放已交付的文字。
 */
export async function replayableMaterials(ctx: MaterialContext, items: readonly SavedMaterial[]): Promise<MaterialReplay> {
	const passed: number[] = [];
	const sections: PromptSection[] = [];
	for (const [index, item] of items.entries()) {
		let valid = false;
		try {
			valid = item.kind === 'note' ? await noteUnchanged(ctx, item)
				: item.kind === 'sample' ? await sampleUnchanged(ctx, item) : await reportUnchanged(ctx, item);
		} catch {
			ctx.signal.throwIfAborted();
		}
		if (valid) {
			passed.push(index);
			sections.push(...item.sections);
		}
	}
	return { passed, sections };
}

/**
 * 发送前复核：构建时实际交付的每一条，必须仍是同一条目（同一下标）通过复核。
 * 不能只比通过数量，否则一条失效、另一条恢复时会误放行；下标按交付顺序生成，顺序也随之确定。
 */
export function materialReplayPreserved(delivered: MaterialReplay, current: MaterialReplay): boolean {
	return delivered.passed.every((index) => current.passed.includes(index));
}

/**
 * 同一任务的后续步骤与续做：恢复已交付报告的完整正文读取入口（Read attachment-report:N）。
 * 只沿用这份记录里随请求真正发出的正文，且仅限来源与版本复核仍通过的报告：不重新解析，也不借用其他任务或新报告。
 * 复核未通过的报告，原来的读取入口一并撤下，避免读到旧报告。
 */
export function restoreReadableReports(ctx: Pick<RunContext, 'attachmentReports'>, items: readonly SavedMaterial[], passed: readonly number[]): void {
	for (const [index, item] of items.entries()) {
		if (item.kind !== 'report' || !item.readable?.length) continue;
		for (const { reference, content } of item.readable) {
			if (passed.includes(index)) ctx.attachmentReports?.set(reference, content);
			else ctx.attachmentReports?.delete(reference);
		}
	}
}

/** 报告来源附件当前的文件身份（设备、inode、大小与时间戳），之后回放只比对它；取不到时留空，回放时改读内容核对。 */
export async function attachmentVersion(ctx: MaterialContext, path: string): Promise<string | undefined> {
	const target = await resolveToolPath(ctx, path, 'read').catch(() => undefined);
	return target ? fileVersion(target) : undefined;
}

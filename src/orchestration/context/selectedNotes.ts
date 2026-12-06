import { Buffer } from 'node:buffer';
import type { App } from 'obsidian';
import type { FileReadPage, NoteRef, RunContext } from '../../types';
import { fileFingerprint, readToolFile, TEXT_LINE_BREAK } from '../../tools/support/fileAccess';
import { isSensitiveFile } from '../../tools/support/fileBackups';
import { authorizedLineRange, normalizeVaultRelativePath, recheckToolPath, resolveToolPath } from '../../tools/support/pathUtils';
import { SkillAccessChangedError } from '../../skills/mentions';
import type { PromptSection } from './promptXml';
import { explicitWritingTargets } from '../../runtime/noteTargets';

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
		if (ref.kind === 'folder' || ref.pastedImage || path !== normalizeVaultRelativePath(path)
			|| !/\.md$/iu.test(path) || seen.has(path)) continue;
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
				if (annotations) yield { section: { tag: 'selected-material', text: annotations }, path, annotationCount, beforeSend };
				continue;
			}
			const body = lines ? lines.join('\n') : content;
			const heading = range && lines
				? `${path}（已附第 ${range[0]}–${range[0] + lines.length - 1} 行原文）`
				: `${path}（已附完整原文）`;
			const section: PromptSection = { tag: 'selected-material', text: `${heading}\n${body}`,
				source: { kind: 'file', path, fingerprint: fileFingerprint(body) } };
			const lineCount = allLines.length;
			const page: FileReadPage | undefined = range ? undefined : { path: target.absolutePath, fingerprint, start: 0, end: lineCount, lineCount };
			yield { section, page, path, annotationCount, ...(annotations && { annotations: { tag: 'selected-material', text: annotations } }), beforeSend };
		} catch {
			ctx.signal.throwIfAborted();
		}
	}
}

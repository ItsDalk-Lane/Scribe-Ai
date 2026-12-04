import { Buffer } from 'node:buffer';
import type { App } from 'obsidian';
import type { FileReadPage, RunContext } from '../../types';
import { fileFingerprint, readToolFile, TEXT_LINE_BREAK } from '../../tools/support/fileAccess';
import { isSensitiveFile } from '../../tools/support/fileBackups';
import { authorizedLineRange, normalizeVaultRelativePath, recheckToolPath, resolveToolPath } from '../../tools/support/pathUtils';
import { SkillAccessChangedError } from '../../skills/mentions';
import type { PromptSection } from './promptXml';

const maxNoteBytes = 8 * 1024;
export const maxSelectedNoteBytes = 16 * 1024;

export interface SelectedNote {
	section: PromptSection;
	page?: FileReadPage;
	beforeSend(): Promise<void>;
}

export async function* selectedNotes(ctx: RunContext, app: App): AsyncGenerator<SelectedNote> {
	const { refs, intent, conversationSource, subagentNotice } = ctx.task.request;
	if (intent === 'review' || ctx.subagentId || ctx.delegatedRun || conversationSource || subagentNotice) return;
	const toolContext = { ...ctx, app };
	const seen = new Set<string>();
	for (const ref of refs) {
		const { path } = ref;
		if (ref.kind === 'folder' || ref.pastedImage || path !== normalizeVaultRelativePath(path)
			|| !/\.md$/iu.test(path) || seen.has(path)) continue;
		seen.add(path);
		try {
			const target = await resolveToolPath(toolContext, path, 'read');
			if (target.vaultPath !== path || isSensitiveFile(toolContext, target)
				|| !target.stat?.isFile() || target.stat.nlink !== 1 || target.stat.size > maxNoteBytes) continue;
			const content = await readToolFile(toolContext, target);
			if (Buffer.byteLength(content) > maxNoteBytes) continue;
			const fingerprint = fileFingerprint(content);
			const range = authorizedLineRange(toolContext, target) ?? ref.lines;
			const allLines = content ? content.split(TEXT_LINE_BREAK) : [];
			if (allLines.at(-1) === '' && allLines.length > 1) allLines.pop();
			const lines = range && allLines.slice(range[0] - 1, range[1]);
			if (lines && !lines.length) continue;
			const body = lines ? lines.join('\n') : content;
			const heading = range && lines
				? `${path}（已附第 ${range[0]}–${range[0] + lines.length - 1} 行原文）`
				: `${path}（已附完整原文）`;
			const section: PromptSection = { tag: 'selected-material', text: `${heading}\n${body}`,
				source: { kind: 'file', path, fingerprint: fileFingerprint(body) } };
			const lineCount = allLines.length;
			const page: FileReadPage | undefined = range ? undefined : { path: target.absolutePath, fingerprint, start: 0, end: lineCount, lineCount };
			yield { section, page, async beforeSend() {
				try {
					const current = await recheckToolPath(toolContext, target, 'read');
					if (current.stat?.nlink === 1
						&& JSON.stringify(authorizedLineRange(toolContext, current) ?? ref.lines) === JSON.stringify(range)
						&& fileFingerprint(await readToolFile(toolContext, current)) === fingerprint) return;
				} catch {
					ctx.signal.throwIfAborted();
				}
				throw new SkillAccessChangedError('发送前所选笔记的授权、位置或内容已变化。');
			} };
		} catch {
			ctx.signal.throwIfAborted();
		}
	}
}

import { MarkdownView } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import type { Annotation } from '../../orchestration/annotations/model';

/** 在新标签页打开批注所属的笔记，并跳到它的原文位置：编辑模式把光标放过去并把图标滚到中间，阅读模式滚到所在行。 */
export async function openAnnotation(plugin: ScribeAiPlugin, record: Annotation): Promise<void> {
	const { app } = plugin;
	const file = app.vault.getFileByPath(record.path);
	if (!file || file.extension !== 'md') return;
	const content = await app.vault.cachedRead(file);
	const from = record.fuzzy?.from ?? record.from;
	const to = record.fuzzy?.to ?? record.to;
	const lines = content.slice(0, Math.max(0, Math.min(from, content.length))).split('\n');
	const line = lines.length - 1;
	const column = lines.at(-1)?.length ?? 0;
	const leaf = app.workspace.getLeaf('tab');
	await leaf.openFile(file, { active: true, eState: {
		cursor: { from, to },
		line: { line: line + 1, startLoc: { line, col: column, offsetEnd: column + Math.max(0, to - from) } },
	} });
	const view = leaf.view;
	if (view instanceof MarkdownView && view.getMode() === 'preview') view.previewMode.applyScroll(line);
	// 编辑视图的图标要等画出来以后再滚。
	else view.containerEl.win.setTimeout(() => {
		view.containerEl.querySelector(`.scribe-annotation-icon[data-scribe-annotation="${record.id}"]`)?.scrollIntoView({ block: 'center' });
	}, 0);
}

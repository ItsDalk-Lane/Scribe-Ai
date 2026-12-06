import { MarkdownView, type App, type TFile } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { locateAll } from '../../orchestration/annotations/locate';
import type { Annotation } from '../../orchestration/annotations/model';
import { isPublicVaultItem } from '../vaultSuggestions';

export function openAnnotationLeaf(app: App, path: string) {
	return app.workspace.getLeavesOfType('markdown').find(leaf => leaf.getViewState().state?.file === path);
}

export async function readAnnotationNote(app: App, file: TFile, leaf = openAnnotationLeaf(app, file.path)): Promise<string> {
	const view = leaf?.view;
	const editor = view && view instanceof MarkdownView && view.getMode() === 'source' ? view.editor : undefined;
	return (editor?.getValue() ?? await app.vault.cachedRead(file)).replace(/\r\n?/gu, '\n');
}

/** 打开批注所属的笔记，定位前按当前内容重新核对原文。 */
export async function openAnnotation(plugin: ScribeAiPlugin, record: Annotation): Promise<boolean> {
	const { app } = plugin;
	const file = app.vault.getFileByPath(record.path);
	if (!file || file.extension !== 'md' || !isPublicVaultItem(app.vault, file)) return false;
	const existing = openAnnotationLeaf(app, file.path);
	const content = await readAnnotationNote(app, file, existing);
	const match = locateAll(content, plugin.services.annotations.recordsOf(record.path)).find(item => item.record === record);
	const leaf = existing ?? app.workspace.getLeaf('tab');
	if (!match || match.lost) {
		if (existing) await app.workspace.revealLeaf(existing);
		else await leaf.openFile(file, { active: true });
		return false;
	}
	const { from, to } = match;
	const lines = content.slice(0, Math.max(0, Math.min(from, content.length))).split('\n');
	const line = lines.length - 1;
	const column = lines.at(-1)?.length ?? 0;
	if (existing) await app.workspace.revealLeaf(existing);
	else await leaf.openFile(file, { active: true, eState: {
		cursor: { from, to },
		line: { line: line + 1, startLoc: { line, col: column, offsetEnd: column + Math.max(0, to - from) } },
	} });
	const view = leaf.view;
	if (view instanceof MarkdownView && view.getMode() === 'preview') view.previewMode.applyScroll(line);
	// 编辑视图的图标要等画出来以后再滚。
	else if (view instanceof MarkdownView) {
		const start = view.editor.offsetToPos(from), end = view.editor.offsetToPos(to);
		view.editor.setSelection(start, end);
		view.editor.scrollIntoView({ from: start, to: end }, true);
	}
	return true;
}

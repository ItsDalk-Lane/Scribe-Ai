import type { App, FileView, MarkdownView, TFile, WorkspaceLeaf } from 'obsidian';
import { fileViewEditor, isNativeFileView } from '../nativeEditor';
import type ScribeAiPlugin from '../../main';
import { locateAll } from '../../orchestration/annotations/locate';
import type { Annotation } from '../../orchestration/annotations/model';
import { isPublicVaultItem } from '../vaultSuggestions';

export function openAnnotationLeaf(app: App, path: string) {
	let found: WorkspaceLeaf | undefined;
	app.workspace.iterateAllLeaves(leaf => {
		if (!found && isNativeFileView(leaf.view) && leaf.view.file?.path === path) found = leaf;
	});
	return found;
}

function preview(view: FileView): view is MarkdownView {
	return view.getViewType() === 'markdown' && (view as MarkdownView).getMode() === 'preview';
}

export async function readAnnotationNote(app: App, file: TFile, leaf = openAnnotationLeaf(app, file.path)): Promise<string> {
	const view = leaf?.view;
	const editor = view && isNativeFileView(view) && view.file === file && !preview(view) ? fileViewEditor(view) : undefined;
	return (editor?.getValue() ?? await app.vault.cachedRead(file)).replace(/\r\n?/gu, '\n');
}

/** 打开批注所属的笔记，定位前按当前内容重新核对原文。 */
export async function openAnnotation(plugin: ScribeAiPlugin, record: Annotation): Promise<boolean> {
	const { app } = plugin;
	const file = app.vault.getFileByPath(record.path);
	if (!file || !isPublicVaultItem(app.vault, file)) return false;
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
	if (!isNativeFileView(view) || view.file !== file) return false;
	if (preview(view)) view.previewMode.applyScroll(line);
	// 编辑视图的图标要等画出来以后再滚。
	else {
		const editor = fileViewEditor(view);
		if (!editor) return false;
		const current = editor.getValue().replace(/\r\n?/gu, '\n');
		const target = current === content ? match : locateAll(current, plugin.services.annotations.recordsOf(record.path))
			.find(item => item.record === record);
		if (!target || target.lost) return false;
		editor.reveal(target.from, target.to);
	}
	return true;
}

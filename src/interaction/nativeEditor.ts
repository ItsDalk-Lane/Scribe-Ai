import { EditorView } from '@codemirror/view';
import { editorInfoField, type App, type Editor, type FileView, type TFile, type View } from 'obsidian';
import { isPublicVaultItem } from './vaultSuggestions';

/** 原生编辑器可能由其他文件视图托管。只使用该编辑区自己的文件，不能回退到当前活动标签页。 */
export function editorFile(view: EditorView, app: App): TFile | null {
	const info = view.state.field(editorInfoField, false);
	let file = info?.file;
	if (!file && app.workspace?.iterateAllLeaves && view.dom.isConnected) {
		// 有些宿主只在文件视图上提供文件。核对编辑器归属，跳过搜索框、弹层及嵌套的其他编辑器。
		app.workspace.iterateAllLeaves(({ view: host }) => {
			if (file || !isFileHost(host) || !host.file || !host.contentEl?.contains(view.dom)) return;
			const editor = exposedEditor(host);
			if (editor && (info?.editor ? info.editor === editor : host.contentEl.querySelector('.cm-editor') === view.dom)) file = host.file;
		});
	}
	return file && isPublicVaultItem(app.vault, file) ? file : null;
}

function isFileHost(view: View): view is FileView {
	return 'file' in view && 'addAction' in view && typeof view.addAction === 'function';
}

function exposedEditor(view: FileView): Editor | undefined {
	const { editor } = view as FileView & { editor?: Editor };
	return editor && typeof editor.getValue === 'function' && typeof editor.offsetToPos === 'function'
		&& typeof editor.setSelection === 'function' && typeof editor.scrollIntoView === 'function' ? editor : undefined;
}

interface FileEditor {
	getValue(): string;
	reveal(from: number, to: number): void;
}

/** 第三方视图有时只内嵌原生编辑区，不直接公开 Editor。内嵌场景须核对文件，不能误用面板里的输入框。 */
export function fileViewEditor(view: FileView): FileEditor | undefined {
	const editor = exposedEditor(view);
	if (editor) return {
		getValue: () => editor.getValue(),
		reveal(from, to) {
			const start = editor.offsetToPos(from), end = editor.offsetToPos(to);
			editor.setSelection(start, end);
			editor.scrollIntoView({ from: start, to: end }, true);
		},
	};
	if (!view.file || !view.contentEl) return;
	for (const root of Array.from(view.contentEl.querySelectorAll<HTMLElement>('.cm-editor'))) {
		const cm = EditorView.findFromDOM(root);
		if (!cm || cm.state.field(editorInfoField, false)?.file !== view.file) continue;
		return {
			getValue: () => cm.state.doc.toString(),
			reveal(from, to) {
				cm.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
			},
		};
	}
	return undefined;
}

export function isNativeFileView(view: View): view is FileView {
	return isFileHost(view) && (view.getViewType() === 'markdown' || Boolean(fileViewEditor(view)));
}

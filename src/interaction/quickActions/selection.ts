import { realpath, stat } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { EditorState, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import { editorInfoField, type FileSystemAdapter, type TFile } from 'obsidian';
import type ScribeAiPlugin from '../../main';
import { isWithinPath, normalizeVaultRelativePath } from '../../tools/support/pathUtils';
import { isPublicVaultItem } from '../vaultSuggestions';

/** 编辑器里一段仍然有效的选区：库内 Markdown、范围里的文字没变。评论与备注和 AI 快捷操作共用。 */
export interface QuickTarget { from: number; to: number; text: string; file: TFile; path: string; changed?: true }

const toolbarHolds = new WeakMap<EditorView, () => void>();

/** 注册当前编辑器的工具栏收起入口；返回注销函数。 */
export function registerToolbarHold(view: EditorView, hold: () => void): () => void {
	toolbarHolds.set(view, hold);
	return () => { toolbarHolds.delete(view); };
}

/** 评论、备注收起后工具栏不再出现，直到选区或文档变化。 */
export function holdQuickToolbar(view: EditorView) { toolbarHolds.get(view)?.(); }

interface SelectionHighlight { from: number; to: number; owner: symbol }
const setHighlightEffect = StateEffect.define<SelectionHighlight | { clear: symbol } | null>();
const highlightMark = Decoration.mark({ class: 'scribe-quick-selection-highlight' });

const selectionHighlightField = StateField.define<{ owner: symbol | null; decorations: DecorationSet }>({
	create: () => ({ owner: null, decorations: Decoration.none }),
	update(value, tr) {
		let { owner, decorations } = value;
		if (tr.docChanged && decorations !== Decoration.none) decorations = decorations.map(tr.changes);
		for (const effect of tr.effects) {
			if (!effect.is(setHighlightEffect)) continue;
			const payload = effect.value;
			if (payload === null) {
				owner = null;
				decorations = Decoration.none;
			} else if ('clear' in payload) {
				if (owner === payload.clear) {
					owner = null;
					decorations = Decoration.none;
				}
			} else {
				const from = Math.max(0, Math.min(payload.from, tr.state.doc.length));
				const to = Math.max(from, Math.min(payload.to, tr.state.doc.length));
				if (from < to) {
					owner = payload.owner;
					decorations = Decoration.set([highlightMark.range(from, to)]);
				} else {
					owner = null;
					decorations = Decoration.none;
				}
			}
		}
		return { owner, decorations };
	},
	provide: field => EditorView.decorations.from(field, value => value.decorations),
});

/** 快捷操作打开弹窗或输入框时，在编辑器中保留被选中文字的背景高亮。 */
export const quickSelectionHighlight: Extension = selectionHighlightField;

/** 在弹层/弹窗接管焦点期间持续高亮指定选区，返回释放函数。 */
export function holdSelectionHighlight(view: EditorView, from: number, to: number): () => void {
	if (from >= to || !view.state.field(selectionHighlightField, false)) return () => {};
	const owner = Symbol('scribe-quick-selection');
	view.dispatch({ effects: setHighlightEffect.of({ from, to, owner }) });
	let released = false;
	return () => {
		if (released) return;
		released = true;
		if (view.dom.isConnected && view.state.field(selectionHighlightField, false)) {
			view.dispatch({ effects: setHighlightEffect.of({ clear: owner }) });
		}
	};
}

function editable(view: EditorView) {
	return view.state.facet(EditorView.editable) && !view.state.facet(EditorState.readOnly);
}

function noteFile(view: EditorView): TFile | null {
	if (!view.dom.closest('.markdown-source-view')) return null;
	return view.state.field(editorInfoField, false)?.file ?? null;
}

/** 当前主选区：库内 Markdown、可编辑、恰好一段、非空。 */
export function selectionTarget(plugin: ScribeAiPlugin, view: EditorView): QuickTarget | undefined {
	const file = noteFile(view);
	if (!file || file.extension !== 'md' || !isPublicVaultItem(plugin.app.vault, file) || !editable(view) || view.state.selection.ranges.length !== 1) return undefined;
	const { from, to } = view.state.selection.main;
	const text = view.state.sliceDoc(from, to);
	return text.trim() ? { from, to, text, file, path: file.path } : undefined;
}

/** 选区是否仍然有效：文件没换、范围里的文字没变、编辑器仍可编辑。 */
export function selectionMatches(plugin: ScribeAiPlugin, view: EditorView, target: QuickTarget): boolean {
	const file = noteFile(view);
	return !target.changed && view.dom.isConnected && editable(view) && file === target.file && target.file.path === target.path
		&& plugin.app.vault.getFileByPath(target.path) === target.file && isPublicVaultItem(plugin.app.vault, target.file)
		&& view.state.sliceDoc(target.from, target.to) === target.text;
}

/** 复核笔记的真实位置：在库内、是普通文件、没有第二个硬链接。 */
export async function verifyNote(plugin: ScribeAiPlugin, path: string): Promise<boolean> {
	try {
		const relativePath = normalizeVaultRelativePath(path);
		if (!relativePath) return false;
		const root = await realpath((plugin.app.vault.adapter as FileSystemAdapter).getBasePath());
		const requested = resolve(root, relativePath);
		const actual = await realpath(requested);
		if (!isWithinPath(root, actual) || relative(requested, actual)) return false;
		const file = await stat(actual);
		return file.isFile() && file.nlink === 1;
	} catch { return false; }
}

/** 写入或发送前复核笔记的真实位置，并且选区没变。 */
export async function verifySelection(plugin: ScribeAiPlugin, view: EditorView, target: QuickTarget): Promise<boolean> {
	if (!selectionMatches(plugin, view, target)) return false;
	return await verifyNote(plugin, target.path) && selectionMatches(plugin, view, target);
}

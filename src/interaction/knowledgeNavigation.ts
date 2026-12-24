import type { App } from 'obsidian';
import type { ChunkLocator, KnowledgeDocumentKind } from '../orchestration/knowledge';
import { tr } from './locales/translate';
import { openSystemDirectory } from './openSystemDirectory';

function documentKindForPath(path: string): KnowledgeDocumentKind | undefined {
	const dot = path.lastIndexOf('.');
	if (dot < 0) return undefined;
	switch (path.slice(dot + 1).toLowerCase()) {
		case 'md': case 'markdown': return 'markdown';
		case 'txt': return 'text';
		case 'pdf': return 'pdf';
		case 'docx': return 'docx';
		case 'xlsx': return 'xlsx';
		default: return undefined;
	}
}

export function knowledgeLocatorText(locator: ChunkLocator | undefined, details: {
	kind?: KnowledgeDocumentKind;
	blockIndexes?: readonly number[];
} = {}): string {
	if (!locator) return '';
	const kind = details.kind ?? documentKindForPath(locator.path);
	const parts: string[] = [];
	if (locator.lineStart !== undefined) {
		parts.push(tr('knowledge-locator-lines', { from: locator.lineStart, to: locator.lineEnd ?? locator.lineStart }));
	}
	if (locator.page !== undefined) {
		const pageEnd = locator.pageEnd ?? locator.page;
		parts.push(pageEnd > locator.page
			? tr('knowledge-locator-pages', { from: locator.page, to: pageEnd })
			: tr('knowledge-locator-page', { page: locator.page }));
	}
	if (locator.sheet !== undefined) {
		if (locator.rowStart !== undefined) {
			parts.push(tr('knowledge-locator-sheet', { sheet: locator.sheet, from: locator.rowStart, to: locator.rowEnd ?? locator.rowStart }));
		} else {
			parts.push(tr('knowledge-locator-sheet-name', { sheet: locator.sheet }));
		}
	}
	// 有行号时只显示行号；字符偏移仅用于没有行号的文本定位。
	if (locator.charStart !== undefined && locator.lineStart === undefined) {
		parts.push(tr('knowledge-locator-chars', { from: locator.charStart, to: locator.charEnd ?? locator.charStart }));
	}
	if (kind === 'docx' && !locator.headingPath?.length && details.blockIndexes?.length) {
		const numbers = [...new Set(details.blockIndexes)].map((index) => index + 1).sort((a, b) => a - b);
		if (numbers.length === 1) parts.push(tr('knowledge-locator-paragraph', { n: numbers[0]! }));
		else if (numbers.length > 1) parts.push(tr('knowledge-locator-paragraphs', { from: numbers[0]!, to: numbers.at(-1)! }));
	}
	if (locator.headingPath?.length) parts.push(tr('knowledge-locator-heading', { heading: locator.headingPath.join(' › ') }));
	return parts.join(' · ');
}

export async function openKnowledgeOriginal(app: App, path: string, locator?: ChunkLocator): Promise<void> {
	const file = app.vault.getFileByPath(path);
	if (!file) throw new Error(tr('knowledge-manager-open-failed'));
	const kind = documentKindForPath(path)
		?? (locator?.page !== undefined ? 'pdf' : locator?.sheet !== undefined ? 'xlsx' : locator?.lineStart !== undefined ? 'text' : undefined);
	// PDF 用 Obsidian 原生文件链接跳转到指定页；无法走链接时仍打开文件，页面上的页码照常显示。
	if (kind === 'pdf' && locator?.page !== undefined) {
		const link = `${path}#page=${locator.page}`;
		if (typeof app.workspace.openLinkText === 'function') {
			try {
				await app.workspace.openLinkText(link, '', 'tab', { active: true });
				return;
			} catch {
				// 链接定位失败时退回直接打开文件。
			}
		}
		const leaf = app.workspace.getLeaf('tab');
		await leaf.openFile(file, { active: true, eState: { subpath: `#page=${locator.page}` } });
		return;
	}
	const leaf = app.workspace.getLeaf('tab');
	try {
		await leaf.openFile(file, { active: true });
	} catch (error) {
		if (kind !== 'docx' && kind !== 'xlsx') throw error;
		// Obsidian 没有可直接显示的 Office 视图时，交给系统默认应用打开，位置仍显示在工具卡片中。
		const base = (app.vault.adapter as { getBasePath?: () => string }).getBasePath?.();
		if (!base) throw error;
		await openSystemDirectory(base.replace(/[\\/]+$/u, '') + '/' + path);
		return;
	}
	// 仅 Markdown/TXT 使用编辑行号；Excel 行号不是编辑行，DOCX/PDF 只打开原文并显示位置。
	if (kind !== undefined && kind !== 'markdown' && kind !== 'text') return;
	const line = locator?.lineStart;
	if (line === undefined) return;
	const view = leaf.view as unknown as {
		getMode?: () => string;
		editor?: {
			setCursor(position: { line: number; ch: number }): void;
			scrollIntoView(range: { from: { line: number; ch: number }; to: { line: number; ch: number } }, center?: boolean): void;
		};
		previewMode?: { applyScroll(line: number): void };
	};
	const target = Math.max(0, line - 1);
	if (view.editor && view.getMode?.() !== 'preview') {
		const position = { line: target, ch: 0 };
		view.editor.setCursor(position);
		view.editor.scrollIntoView({ from: position, to: position }, true);
	} else {
		view.previewMode?.applyScroll(target);
	}
}
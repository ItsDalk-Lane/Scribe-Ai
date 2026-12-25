import { randomUUID } from 'node:crypto';
import { isVisibleVaultRelativePath } from '../vaultPaths';
import { createNovelProject, isNovelMetadata, isNovelPath, novelMetadataPath, parseNovelBook } from './format';
import { assertPath, layout } from './format/schema';
import type { NovelBook } from './model';
import { notesOf } from './model';
import type { NovelDrive } from './storage';
import { isRecordPath, withRecords } from './records';

export interface Snapshot {
	book: NovelBook;
	files: Map<string, string>;
	/** External edits can require review before a new status is persisted. */
	diskStatus?: NovelBook['status'];
}

export function bookRoots(drive: NovelDrive): string[] {
	return drive.paths().filter(path => isVisibleVaultRelativePath(path) && isNovelMetadata(path))
		.map(path => path.slice(0, -layout.meta[1].length - 1)).filter(Boolean).sort((a, b) => a.localeCompare(b));
}

export function belongsToBook(root: string, path: string): boolean {
	return isNovelPath(root, path) || isRecordPath(root, path);
}

export function fromFiles(root: string, files: Map<string, string>, previous?: Snapshot): Snapshot {
	return {book: withRecords(parseNovelBook(root, files, previous), files), files};
}

export async function readBook(drive: NovelDrive, root: string, previous?: Snapshot): Promise<Snapshot> {
	assertPath(root);
	const paths = drive.paths().filter(path => belongsToBook(root, path)).sort();
	const files = new Map<string, string>();
	let size = 0;
	for (let i = 0; i < paths.length; i += 12) {
		const block = await Promise.all(paths.slice(i, i + 12).map(async path => [path, await drive.read(path)] as const));
		for (const [path, raw] of block) {
			if (raw === null) throw new Error('文件列表已变化，请刷新后重试。');
			size += raw.length;
			if (size > 64 * 1024 * 1024) throw new Error('本书内容过大，请先将非创作资料移至素材或存档目录。');
			files.set(path, raw);
		}
	}
	if (previous && previous.book.root === root && previous.files.size === paths.length &&
		paths.every(path => previous.files.get(path) === files.get(path))) return previous;
	return fromFiles(root, files, previous);
}

/** Publish metadata last. A failed creation never publishes a partial project as a usable book. */
export async function createBook(drive: NovelDrive, root: string, title: string): Promise<void> {
	assertPath(root);
	if (drive.exists(root) || bookRoots(drive).some(path => root.startsWith(path + '/') || path.startsWith(root + '/'))) {
		throw new Error('目录已存在或位于另一本书中。请为新书选择独立的新目录。');
	}
	const {folders, files} = createNovelProject(root, title, randomUUID());
	const created: [string, string][] = [];
	try {
		for (const folder of folders) await drive.mkdir(folder);
		const metadata = novelMetadataPath(root);
		for (const [path, content] of [...files].sort(([a], [b]) => Number(a === metadata) - Number(b === metadata))) {
			await drive.change(path, null, content);
			created.push([path, content]);
		}
	} catch (error) {
		// Retain externally modified files and the empty directories. No recursive delete of user-owned folders.
		for (const [path, raw] of created.reverse()) await drive.change(path, raw, null).catch(() => {});
		throw new Error((error instanceof Error ? error.message : '新建失败。') + ' 请检查目标目录，已修改的文件及目录会保留。');
	}
}

export function manuscript(book: NovelBook, mode: 'md' | 'txt'): string {
	const chapters = notesOf(book, 'chapter');
	if (!chapters.length || chapters.some(chapter => chapter.readOnly)) throw new Error('没有可导出的完整章节，请先检查正文文件。');
	return [(mode === 'md' ? '# ' : '') + book.title, ...chapters.map(chapter =>
		(mode === 'md' ? '## ' : '') + chapter.fields.name + '\n\n' + (chapter.fields.body ?? ''))].join('\n\n') + '\n';
}

export async function exportManuscript(drive: NovelDrive, book: NovelBook, mode: 'md' | 'txt', target: string) {
	assertPath(target);
	if (!target.endsWith('.' + mode) || bookRoots(drive).some(root => target.startsWith(root + '/')) || drive.exists(target)) {
		throw new Error('请选择小说目录外未被占用的导出路径。');
	}
	await drive.change(target, null, manuscript(book, mode));
}

import { lstat, realpath } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import type { App, Editor, FileSystemAdapter, MarkdownView, TFile } from 'obsidian';
import { assertPath } from '../../../orchestration/novel/format/schema';
import type { FileText, NovelDrive } from '../../../orchestration/novel/storage';
import { isVisibleVaultRelativePath } from '../../../orchestration/vaultPaths';
import { hasFileErrorCode, isWithinPath, sameVersion } from '../../../tools/support/pathUtils';
import { isPublicVaultPath } from '../../vaultSuggestions';

const conflict = (path: string) => new Error('笔记已变动或有未同步的编辑窗口，请核对后重试。' + path);
const unavailable = (path: string) => new Error('此路径在库外、受保护、包含链接或并非普通文件。' + path);
const reserved = (path: string) => new Error('文件或目录已存在。' + path);
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const sameText = (a: string, b: string) => a === b || a.replace(/\r\n/gu, '\n') === b.replace(/\r\n/gu, '\n');

function activeEditor(app: App, file: TFile, path: string) {
	if (file.extension.toLowerCase() !== 'md') return;
	let current: {view: MarkdownView; text: string} | undefined;
	for (const leaf of app.workspace.getLeavesOfType('markdown')) {
		// Deferred leaves have no live editor. Looking them up must not open the note.
		const view = leaf.view as Partial<MarkdownView>;
		if (view.file?.path !== path || view.getMode?.() !== 'source') continue;
		if (view.file !== file || !view.editor || !view.save) throw conflict(path);
		const text = view.editor.getValue();
		if (current && text !== current.text) throw conflict(path);
		current ??= {view: view as MarkdownView, text};
	}
	return current;
}

/** Leave the unchanged prefix and suffix in the editor so cursor anchors outside the patch survive. */
function replace(editor: Editor, before: string, after: string) {
	let from = 0, oldEnd = before.length, newEnd = after.length;
	while (from < oldEnd && from < newEnd && before[from] === after[from]) from++;
	while (oldEnd > from && newEnd > from && before[oldEnd - 1] === after[newEnd - 1]) {
		oldEnd--;
		newEnd--;
	}
	// A shared half of two different emoji must stay inside the replacement.
	if (from > 0 && /[\uD800-\uDBFF]/u.test(before[from - 1]!)) from--;
	if (oldEnd < before.length && /[\uDC00-\uDFFF]/u.test(before[oldEnd]!)) { oldEnd++; newEnd++; }
	editor.transaction({changes: [{from: editor.offsetToPos(from), to: editor.offsetToPos(oldEnd),
		text: after.slice(from, newEnd)}]}, 'scribe-novel');
}

interface Snapshot {
	file: TFile;
	mtime: number;
	size: number;
	disk: string;
}

export interface NovelVaultDrive extends NovelDrive {
	invalidate(path: string): void;
}

export function createNovelDrive(app: App): NovelVaultDrive {
	const {vault} = app;
	const adapter = vault.adapter as FileSystemAdapter;
	const base = typeof adapter.getBasePath === 'function' ? adapter.getBasePath() : '';
	let root: Promise<string> | undefined;
	const cache = new Map<string, Snapshot>();
	const edits = new WeakMap<Editor, {file: TFile; disk: string; buffer: string}>();
	const changing = new Set<string>();

	function invalidate(path: string) {
		if (!path) cache.clear();
		else if (!cache.delete(path)) {
			for (const key of cache.keys()) if (key.startsWith(path + '/')) cache.delete(key);
		}
	}

	function check(path: string, folder = false) {
		assertPath(path);
		if (!base || !isPublicVaultPath(vault, path) || (!folder && !/\.(?:md|base|txt)$/iu.test(path))) throw unavailable(path);
	}

	/** A path in the index can still resolve to an external file or to a newly replaced parent. */
	async function inspect(path: string, folder = false) {
		check(path, folder);
		const boundary = await (root ??= realpath(base));
		const target = resolve(boundary, path);
		if (!isWithinPath(boundary, target) || target === boundary) throw unavailable(path);
		const stat = await lstat(target).catch((e: unknown) => {
			if (!hasFileErrorCode(e, 'ENOENT')) throw e;
		});
		if (!stat) return;
		if ((folder ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
			|| relative(target.normalize('NFC'), (await realpath(target)).normalize('NFC'))) throw unavailable(path);
		return stat;
	}

	function assertFile(path: string, file: TFile) {
		if (file.path !== path || vault.getFileByPath(path) !== file) throw conflict(path);
	}

	async function diskText(path: string, file: TFile, refresh: boolean) {
		const cached = cache.get(path);
		if (!refresh && cached?.file === file && cached.mtime === file.stat.mtime && cached.size === file.stat.size) return cached.disk;
		const stat = await inspect(path);
		if (!stat) throw conflict(path);
		assertFile(path, file);
		const disk = await vault.read(file);
		const after = await inspect(path);
		assertFile(path, file);
		if (!after || !sameVersion(after, stat)) throw conflict(path);
		if (cache.size >= 2000) cache.delete(cache.keys().next().value!);
		cache.set(path, {file, disk, mtime: file.stat.mtime, size: file.stat.size});
		return disk;
	}

	// Never accept an unrelated disk edit as the base for an already-dirty editor.
	function buffer(path: string, file: TFile, disk: string) {
		const found = activeEditor(app, file, path);
		if (!found) return;
		const {view, text} = found;
		const prior = edits.get(view.editor);
		if (!sameText(disk, text)) {
			if (prior?.file === file && !sameText(prior.disk, disk) && !sameText(prior.buffer, disk)) throw conflict(path);
			if (prior?.file !== file && typeof view.data === 'string' && !sameText(view.data, disk) && !sameText(view.data, text)) throw conflict(path);
		}
		edits.set(view.editor, {file, disk, buffer: text});
		return found;
	}

	async function read(path: string): Promise<FileText> {
		check(path);
		const file = vault.getFileByPath(path);
		if (!file) {
			if (vault.getAbstractFileByPath(path) || await inspect(path)) throw conflict(path);
			return null;
		}
		const disk = await diskText(path, file, false);
		return buffer(path, file, disk)?.text ?? disk;
	}

	async function mkdir(path: string) {
		check(path, true);
		if (await inspect(path, true)) return;
		const parent = parentOf(path);
		if (parent) await mkdir(parent);
		if (vault.getAbstractFileByPath(path)) throw reserved(path);
		await vault.createFolder(path);
		if (!await inspect(path, true)) throw unavailable(path);
	}

	async function free(path: string) {
		check(path);
		const parent = parentOf(path);
		if (parent) await mkdir(parent);
		if (vault.getAbstractFileByPath(path) || await inspect(path)) throw reserved(path);
	}

	async function existing(path: string, before: string) {
		const file = vault.getFileByPath(path);
		if (!file) throw conflict(path);
		const disk = await diskText(path, file, true);
		const open = buffer(path, file, disk);
		if ((open?.text ?? disk) !== before) throw conflict(path);
		return {file, disk, open};
	}

	async function flush(path: string, file: TFile, view: MarkdownView, expected: string) {
		if (view.file !== file || view.editor.getValue() !== expected) throw conflict(path);
		await view.save();
		const disk = await diskText(path, file, true);
		if (!sameText(disk, expected) || (activeEditor(app, file, path)?.text ?? expected) !== expected) throw conflict(path);
		edits.set(view.editor, {file, disk, buffer: expected});
	}

	async function readyToMove(path: string, before: string) {
		const {file, disk, open} = await existing(path, before);
		if (open && !sameText(disk, before)) await flush(path, file, open.view, before);
		return file;
	}

	function checkSource(path: string, file: TFile, expected: string) {
		assertFile(path, file);
		if ((activeEditor(app, file, path)?.text ?? expected) !== expected) throw conflict(path);
	}

	async function exclusive(paths: string[], run: () => Promise<void>) {
		for (const path of paths) {
			check(path);
			if (changing.has(path)) throw conflict(path);
		}
		for (const path of paths) changing.add(path);
		try { await run(); }
		finally {
			for (const path of paths) { changing.delete(path); invalidate(path); }
		}
	}

	return {
		invalidate, mkdir, read,
		paths: () => vault.getMarkdownFiles().map(f => f.path).filter(p => isVisibleVaultRelativePath(p) && isPublicVaultPath(vault, p)),
		exists(path) {
			check(path, true);
			return vault.getAbstractFileByPath(path) !== null;
		},
		change(path, before, after) {
			return exclusive([path], async () => {
				if (before === null) {
					if (after === null) throw conflict(path);
					await free(path);
					await vault.create(path, after);
				} else if (after === null) {
					const file = await readyToMove(path, before);
					checkSource(path, file, before);
					// Merges and rollback must stay reversible even when the vault prefers permanent deletion.
					if (!await adapter.trashSystem(path)) {
						// The system trash attempt can yield to a disk change or an editor update.
						const disk = await diskText(path, file, true);
						checkSource(path, file, before);
						if (!sameText(disk, before)) throw conflict(path);
						await adapter.trashLocal(path);
					}
				} else {
					const {file, open} = await existing(path, before);
					if (after === before) return;
					assertFile(path, file);
					if (open) {
						if (activeEditor(app, file, path)?.text !== before || open.view.file !== file) throw conflict(path);
						replace(open.view.editor, before, after);
						await flush(path, file, open.view, after);
					} else {
						await vault.process(file, current => {
							assertFile(path, file);
							if (current !== before || activeEditor(app, file, path)) throw conflict(path);
							return after;
						});
					}
				}
			});
		},
		move(path, to, before) {
			return exclusive([path, to], async () => {
				await free(to);
				const file = await readyToMove(path, before);
				if (vault.getAbstractFileByPath(to) || await inspect(to)) throw reserved(to);
				checkSource(path, file, before);
				// Only move the target. The adoption batch owns every structured link it updates.
				await vault.rename(file, to);
			});
		},
	};
}

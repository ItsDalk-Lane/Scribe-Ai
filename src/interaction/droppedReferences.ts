import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { App, FileSystemAdapter, TAbstractFile } from 'obsidian';
import type { NoteRef } from '../types';
import { isWithinPath } from '../tools/support/pathUtils';
import { tr } from './skills/dialog';
import { droppedPath } from './skills/importDialogs';
import { isPublicVaultItem, isVaultFolder } from './vaultSuggestions';

/** 库内文件列表拖动时，Obsidian 只把拖动的项目记在拖拽管理器里，数据传输对象中没有文件。 */
interface ObsidianDraggable {
	type?: string;
	file?: TAbstractFile;
	files?: TAbstractFile[];
}

export interface ResolvedReferences {
	refs: NoteRef[];
	error?: string;
}

const privateItemError = () => tr('配置目录和插件私有目录不能作为聊天资料添加。', 'Configuration and plugin data folders cannot be added to chat.');
const rootItemError = () => tr('不能直接添加整个笔记库根目录。', 'The vault root folder cannot be added directly.');

function obsidianDraggedItems(app: App): TAbstractFile[] {
	const draggable = (app as App & { dragManager?: { draggable?: ObsidianDraggable | null } }).dragManager?.draggable;
	if (draggable?.type === 'file' && draggable.file) return [draggable.file];
	if (draggable?.type === 'files' && Array.isArray(draggable.files)) return draggable.files.filter(Boolean);
	return [];
}

/** 把库内文件和文件夹转成资料引用，跳过配置目录、插件私有目录和库根目录。 */
export function vaultItemsToReferences(app: Pick<App, 'vault'>, items: readonly TAbstractFile[]): ResolvedReferences {
	const refs: NoteRef[] = [];
	const errors = new Set<string>();
	for (const item of items) {
		if (!item.path || item.path === '/') errors.add(rootItemError());
		else if (!isPublicVaultItem(app.vault, item)) errors.add(privateItemError());
		else if (!refs.some(({ path }) => path === item.path)) refs.push({ path: item.path, kind: isVaultFolder(item) ? 'folder' : 'file' });
	}
	return { refs, error: errors.size ? [...errors].join(' ') : undefined };
}

/** 拖动经过输入框时判断能否添加。数据传输对象的内容要到松手时才能读取，这里只看类型。 */
export function hasDroppableReferences(app: App, dataTransfer: DataTransfer | null): boolean {
	if (obsidianDraggedItems(app).length) return true;
	const types = dataTransfer ? Array.from(dataTransfer.types) : [];
	return types.includes('Files') || types.includes('text/uri-list');
}

export async function resolveDroppedReferences(
	app: App,
	dataTransfer: DataTransfer | null,
	doc: Document,
	options: { vaultOnly?: boolean } = {},
): Promise<ResolvedReferences> {
	const dropped = dataTransfer ? Array.from(dataTransfer.files) : [];
	// 数据传输对象里有真实文件时以它为准，拖拽管理器可能还留着上一次库内拖动的记录。
	if (!dropped.length) {
		const items = obsidianDraggedItems(app);
		if (items.length) return vaultItemsToReferences(app, items);
	}
	const refs: NoteRef[] = [];
	const errors = new Set<string>();
	const paths: string[] = [];
	if (dropped.length) {
		for (const file of dropped) {
			const path = droppedPath(file, doc);
			if (path && !paths.includes(path)) paths.push(path);
		}
		if (!paths.length) errors.add(tr('无法读取拖入项目的本地路径。', 'Unable to read the local path for the dropped item.'));
	} else if (dataTransfer) {
		for (const line of dataTransfer.getData('text/uri-list').split(/\r?\n/u)) {
			const uri = line.trim();
			if (!uri.startsWith('file://')) continue;
			try { paths.push(fileURLToPath(uri)); } catch { /* 忽略格式无效的文件地址。 */ }
		}
	}

	const basePath = (app.vault.adapter as Partial<FileSystemAdapter> | undefined)?.getBasePath?.();
	const root = basePath ? await realpath(basePath).catch(() => basePath) : undefined;
	for (const path of paths) {
		if (!isAbsolute(path)) {
			errors.add(tr('无法读取拖入项目的完整路径。', 'Unable to read the full path for the dropped item.'));
			continue;
		}
		const info = await stat(path).catch(() => undefined);
		const kind = !info ? undefined : info.isDirectory() ? 'folder' : info.isFile() ? 'file' : undefined;
		if (!kind) {
			errors.add(tr('无法访问拖入的文件或文件夹，或它不是普通文件。', 'The dropped item cannot be read, or it is not a regular file or folder.'));
			continue;
		}
		// 桌面拖入的路径可能就在当前笔记库内，按真实位置归一为库内路径。
		const target = root ? await realpath(path).catch(() => path) : path;
		if (root && target === root) {
			errors.add(rootItemError());
			continue;
		}
		const inside = Boolean(root && isWithinPath(root, target));
		const vaultPath = root && inside ? relative(root, target).split(sep).join('/') : '';
		if (inside && !isPublicVaultItem(app.vault, { path: vaultPath } as TAbstractFile)) {
			errors.add(privateItemError());
			continue;
		}
		if (!inside && options.vaultOnly) {
			errors.add(tr('当前模式只支持添加库内资料，无法添加库外文件或文件夹。', 'Only files and folders inside the vault can be added here.'));
			continue;
		}
		const refPath = inside ? app.vault.getAbstractFileByPath?.(vaultPath)?.path ?? vaultPath : path;
		if (!refs.some(({ path: taken }) => taken === refPath)) {
			refs.push(inside ? { path: refPath, kind } : { path: refPath, kind, addedExternal: true });
		}
	}
	if (!refs.length && !errors.size) errors.add(tr('拖入的内容不是文件或文件夹。', 'The dropped item is not a file or folder.'));
	return { refs, error: errors.size ? [...errors].join(' ') : undefined };
}

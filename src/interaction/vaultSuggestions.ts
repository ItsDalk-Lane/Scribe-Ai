import type { App, TAbstractFile, TFolder, Vault } from 'obsidian';

export function isVaultFolder(item: TAbstractFile): item is TFolder {
	return 'children' in item;
}

/** 配置目录和插件私有存储里的文件不作为聊天资料。 */
export function isPublicVaultItem(vault: Pick<Vault, 'configDir'>, { path }: TAbstractFile): boolean {
	return isPublicVaultPath(vault, path);
}

export function isPublicVaultPath(vault: Pick<Vault, 'configDir'>, path: string): boolean {
	const folded = path.toLowerCase();
	return ![vault.configDir.toLowerCase(), '.scribe-ai'].some((root) => folded === root || folded.startsWith(`${root}/`));
}

export function vaultSuggestions<T extends TAbstractFile>(app: Pick<App, 'vault' | 'workspace'>, query: string,
	accepts: (item: TAbstractFile) => item is T, limit = 40): T[] {
	const { vault, workspace } = app;
	const publicItem = (item: TAbstractFile) => isPublicVaultItem(vault, item);
	const needle = query.trim().toLocaleLowerCase();
	const results = new Map<string, T>();
	if (!needle) {
		for (const path of workspace.getLastOpenFiles().slice(0, limit)) {
			const item = vault.getAbstractFileByPath(path);
			if (item && publicItem(item) && accepts(item)) results.set(item.path, item);
		}
		for (const item of vault.getRoot().children) {
			if (results.size === limit) break;
			if (publicItem(item) && accepts(item)) results.set(item.path, item);
		}
		return [...results.values()];
	}
	const slash = query.lastIndexOf('/');
	const prefix = slash > 0 ? vault.getAbstractFileByPath(query.slice(0, slash).trim()) : null;
	if (prefix && isVaultFolder(prefix) && !publicItem(prefix)) return [];
	const ranked: T[][] = [[], [], [], [], []];
	const levels = [(prefix && isVaultFolder(prefix) ? prefix : vault.getRoot()).children[Symbol.iterator]()];
	while (levels.length) {
		const next = levels.at(-1)!.next();
		if (next.done) { levels.pop(); continue; }
		const item = next.value;
		if (!publicItem(item)) continue;
		if (isVaultFolder(item)) levels.push(item.children[Symbol.iterator]());
		if (!accepts(item)) continue;
		const name = item.name.toLocaleLowerCase();
		const path = item.path.toLocaleLowerCase();
		const rank = name === needle || path === needle ? 4 : name.startsWith(needle) ? 3
			: name.includes(needle) ? 2 : path.includes(needle) ? 1 : 0;
		if (rank && ranked[rank]!.length < limit) ranked[rank]!.push(item);
		if (ranked[4]!.length === limit) break;
	}
	return ranked.reverse().flat().slice(0, limit);
}

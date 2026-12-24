import { applyCategories, evaluateScopePath, isPathWithinDirectory, normalizeDirectoryPath, normalizeVaultRelativePath, DEFAULT_KNOWLEDGE_CATEGORIES, type KnowledgeCategoryConfig, type KnowledgeConfig, type KnowledgeConfigPatch, type KnowledgeScope } from '../orchestration/knowledge';
import { SCRIBE_DATA_DIRECTORY } from '../orchestration/storage/paths';

export interface KnowledgeScopeDraft {
	scope: KnowledgeScope;
	excludeDirectories: string[];
	excludeFiles: string[];
	categories: Required<KnowledgeCategoryConfig>;
}

export interface ScopeTreeNode {
	path: string;
	name: string;
	kind: 'folder' | 'file';
	children: ScopeTreeNode[];
}

export interface ScopeVaultLike {
	configDir?: string;
	getAllFolders?: (includeRoot?: boolean) => ReadonlyArray<{ path: string }>;
	getFiles?: () => ReadonlyArray<{ path: string }>;
	getMarkdownFiles?: () => ReadonlyArray<{ path: string }>;
}

export interface ScopeCounts {
	total: number;
	effective: number;
	excluded: number;
}

export interface ScopePathOptions {
	configDir?: string;
	pluginDataDir?: string;
	memoryRoots?: readonly string[];
}

function pathOptions(options: ScopePathOptions) {
	return {
		...(options.configDir ? { configDir: options.configDir } : {}),
		...(options.pluginDataDir ? { pluginDataDir: options.pluginDataDir } : {}),
		...(options.memoryRoots ? { memoryRoots: options.memoryRoots } : {}),
	};
}

function comparePath(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function parentPath(path: string): string {
	const index = path.lastIndexOf('/');
	return index < 0 ? '' : path.slice(0, index);
}

function baseName(path: string): string {
	const index = path.lastIndexOf('/');
	return index < 0 ? path : path.slice(index + 1);
}

export function draftFromConfig(config: Pick<KnowledgeConfig, 'scope' | 'excludeDirectories' | 'excludeFiles' | 'categories'>): KnowledgeScopeDraft {
	return {
		scope: { ...config.scope },
		excludeDirectories: [...config.excludeDirectories],
		excludeFiles: [...config.excludeFiles],
		categories: applyCategories(config.categories),
	};
}

export function patchFromScopeDraft(draft: KnowledgeScopeDraft): KnowledgeConfigPatch {
	return {
		scope: { ...draft.scope },
		excludeDirectories: [...draft.excludeDirectories],
		excludeFiles: [...draft.excludeFiles],
		categories: { ...draft.categories },
	};
}

/** 读取库内可选范围：保留空目录，过滤受保护、隐藏和非文档路径。 */
export function readVaultScopeFiles(vault: ScopeVaultLike, pluginDataDir = SCRIBE_DATA_DIRECTORY, memoryRoots?: readonly string[]): { folders: string[]; files: string[] } {
	const options = { configDir: vault.configDir, pluginDataDir, ...(memoryRoots ? { memoryRoots } : {}) };
	const allowedFile = (path: string): string | undefined => {
		const normalized = normalizeVaultRelativePath(path);
		if (!normalized) return undefined;
		const evaluation = evaluateScopePath(normalized, {
			categories: DEFAULT_KNOWLEDGE_CATEGORIES, excludeDirectories: [], excludeFiles: [], ...pathOptions(options),
		});
		return evaluation.allowed ? evaluation.path : undefined;
	};
	const allowedFolder = (path: string): string | undefined => {
		const normalized = normalizeDirectoryPath(path);
		if (!normalized) return undefined;
		const evaluation = evaluateScopePath(normalized, {
			isDirectory: true, excludeDirectories: [], excludeFiles: [], ...pathOptions(options),
		});
		return evaluation.allowed ? evaluation.path : undefined;
	};
	const rawFiles = vault.getFiles?.() ?? vault.getMarkdownFiles?.() ?? [];
	const files = [...new Set(rawFiles.flatMap((file) => {
		const path = allowedFile(file.path);
		return path ? [path] : [];
	}))].sort(comparePath);
	const folders = new Set<string>();
	const addFolder = (path: string) => {
		for (let current = path; current; current = parentPath(current)) {
			const allowed = allowedFolder(current);
			if (!allowed) break;
			folders.add(allowed);
		}
	};
	for (const folder of vault.getAllFolders?.(true) ?? []) {
		const allowed = allowedFolder(folder.path);
		if (allowed) addFolder(allowed);
	}
	for (const file of files) {
		const parent = parentPath(file);
		if (parent) addFolder(parent);
	}
	return { folders: [...folders].sort(comparePath), files };
}

/** 构造层级目录树；文件夹排在前面，并保留空目录。 */
export function buildScopeTree(folders: readonly string[], files: readonly string[]): ScopeTreeNode[] {
	const roots: ScopeTreeNode[] = [];
	const nodes = new Map<string, ScopeTreeNode>();
	const ensureFolder = (raw: string): ScopeTreeNode | undefined => {
		const path = normalizeDirectoryPath(raw);
		if (!path) return undefined;
		const existing = nodes.get(path);
		if (existing) return existing;
		const node: ScopeTreeNode = { path, name: baseName(path), kind: 'folder', children: [] };
		nodes.set(path, node);
		const parent = parentPath(path);
		const container = parent ? ensureFolder(parent) : undefined;
		(container ? container.children : roots).push(node);
		return node;
	};
	for (const folder of [...folders].sort(comparePath)) ensureFolder(folder);
	for (const raw of [...files].sort(comparePath)) {
		const path = normalizeVaultRelativePath(raw);
		if (!path || nodes.has(path)) continue;
		const node: ScopeTreeNode = { path, name: baseName(path), kind: 'file', children: [] };
		nodes.set(path, node);
		const parent = parentPath(path);
		const container = parent ? ensureFolder(parent) : undefined;
		(container ? container.children : roots).push(node);
	}
	const sortNodes = (list: ScopeTreeNode[]) => {
		list.sort((a, b) => (a.kind === b.kind ? comparePath(a.path, b.path) : a.kind === 'folder' ? -1 : 1));
		for (const node of list) if (node.children.length) sortNodes(node.children);
	};
	sortNodes(roots);
	return roots;
}

/** 大目录判定阈值：直接子项或整棵子树过大时默认折叠，避免一次渲染全库。 */
export const SCOPE_TREE_COLLAPSE_CHILDREN = 30;
export const SCOPE_TREE_COLLAPSE_DESCENDANTS = 120;

export function isLargeScopeFolder(node: ScopeTreeNode): boolean {
	if (node.kind !== 'folder') return false;
	if (node.children.length > SCOPE_TREE_COLLAPSE_CHILDREN) return true;
	let count = 0;
	const stack = [...node.children];
	while (stack.length) {
		const child = stack.pop()!;
		count++;
		if (count > SCOPE_TREE_COLLAPSE_DESCENDANTS) return true;
		stack.push(...child.children);
	}
	return false;
}

/** 搜索时自动展开匹配路径的祖先；大目录自身匹配时仍保持折叠，由用户点开。 */
export function scopeSearchExpandedFolders(nodes: readonly ScopeTreeNode[], query: string): ReadonlySet<string> {
	const needle = query.trim().toLocaleLowerCase();
	const expanded = new Set<string>();
	if (!needle) return expanded;
	const visit = (node: ScopeTreeNode): boolean => {
		const self = node.path.toLocaleLowerCase().includes(needle) || node.name.toLocaleLowerCase().includes(needle);
		let below = false;
		for (const child of node.children) if (visit(child)) below = true;
		if (node.kind === 'folder' && below && (!self || !isLargeScopeFolder(node))) expanded.add(node.path);
		return self || below;
	};
	for (const node of nodes) visit(node);
	return expanded;
}

/** 搜索过滤：保留匹配节点及其祖先；目录自身匹配时保留整棵子树。 */
export function filterScopeTree(nodes: readonly ScopeTreeNode[], query: string): ScopeTreeNode[] {
	const needle = query.trim().toLocaleLowerCase();
	if (!needle) return [...nodes];
	const filter = (node: ScopeTreeNode): ScopeTreeNode | undefined => {
		if (node.path.toLocaleLowerCase().includes(needle) || node.name.toLocaleLowerCase().includes(needle)) return node;
		const children = node.children.flatMap((child) => {
			const matched = filter(child);
			return matched ? [matched] : [];
		});
		return children.length ? { ...node, children } : undefined;
	};
	return nodes.flatMap((node) => {
		const matched = filter(node);
		return matched ? [matched] : [];
	});
}

export function isExcludedByDirectory(path: string, excludeDirectories: readonly string[]): boolean {
	return excludeDirectories.some((directory) => isPathWithinDirectory(path, directory));
}

export function isFileExcluded(path: string, draft: Pick<KnowledgeScopeDraft, 'excludeDirectories' | 'excludeFiles'>): boolean {
	return draft.excludeFiles.includes(path) || isExcludedByDirectory(path, draft.excludeDirectories);
}

export function isFolderExcluded(path: string, draft: Pick<KnowledgeScopeDraft, 'excludeDirectories'>): boolean {
	return isExcludedByDirectory(path, draft.excludeDirectories);
}

export function isScopeDirectoryBlocked(path: string, draft: Pick<KnowledgeScopeDraft, 'excludeDirectories'>): boolean {
	return isExcludedByDirectory(path, draft.excludeDirectories);
}

export function isExclusionBlocked(path: string, kind: 'folder' | 'file', draft: Pick<KnowledgeScopeDraft, 'scope'>): boolean {
	if (draft.scope.kind !== 'directory') return false;
	return kind === 'folder' ? isPathWithinDirectory(draft.scope.path, path) : path === draft.scope.path;
}

export function toggleScopeExclusion(draft: KnowledgeScopeDraft, target: { path: string; kind: 'folder' | 'file' }): KnowledgeScopeDraft {
	if (isExclusionBlocked(target.path, target.kind, draft)) return draft;
	if (target.kind === 'folder') {
		const exists = draft.excludeDirectories.includes(target.path);
		return {
			...draft,
			excludeDirectories: exists
				? draft.excludeDirectories.filter((item) => item !== target.path)
				: [...draft.excludeDirectories, target.path].sort(comparePath),
		};
	}
	const exists = draft.excludeFiles.includes(target.path);
	return {
		...draft,
		excludeFiles: exists
			? draft.excludeFiles.filter((item) => item !== target.path)
			: [...draft.excludeFiles, target.path].sort(comparePath),
	};
}

/** 实时计算所选范围、类别与排除项下的有效/排除文档数；不读写磁盘。 */
export function previewScopeCounts(files: readonly string[], draft: Pick<KnowledgeScopeDraft, 'scope' | 'excludeDirectories' | 'excludeFiles' | 'categories'>, options: ScopePathOptions = {}): ScopeCounts {
	const extra = pathOptions(options);
	const categories = applyCategories(draft.categories);
	let total = 0;
	let effective = 0;
	for (const raw of new Set(files)) {
		const path = normalizeVaultRelativePath(raw);
		if (!path) continue;
		const candidate = evaluateScopePath(path, {
			categories: DEFAULT_KNOWLEDGE_CATEGORIES, excludeDirectories: [], excludeFiles: [], ...extra,
		});
		if (!candidate.allowed) continue;
		if (draft.scope.kind === 'directory' && !isPathWithinDirectory(candidate.path, draft.scope.path)) continue;
		total++;
		const allowed = evaluateScopePath(path, {
			categories, excludeDirectories: draft.excludeDirectories, excludeFiles: draft.excludeFiles, ...extra,
		});
		if (allowed.allowed) effective++;
	}
	return { total, effective, excluded: total - effective };
}
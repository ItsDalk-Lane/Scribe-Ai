import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { MemoryError, type MemoryCategory, type MemoryScope } from './types';

export const DEFAULT_MEMORY_ROOT = 'Scribe 记忆';
export const MEMORY_PRIVATE_DIRECTORY = '.scribe-ai/long-term-memory';
export const MEMORY_MARKER_KEY = 'scribe-memory';
export const MEMORY_MARKER_VERSION = 1;

const categoryFolders: Record<MemoryCategory, string> = {
	preference: '偏好',
	decision: '项目决定',
	experience: '经验',
};
const folderCategories = new Map(Object.entries(categoryFolders).map(([category, folder]) => [folder, category as MemoryCategory]));

/** 工作区范围 ID 的固定前缀与格式，绝不把真实目录写进条目或路径。 */
export const WORKSPACE_SCOPE_ID_PATTERN = /^ws-[a-f0-9]{32}$/u;
export const ENTRY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u;

function unsafePart(part: string): boolean {
	return part.length === 0 || part === '.' || part === '..' || part.startsWith('.')
		|| /[\p{Cc}<>:"|?*#^[\]\\]/u.test(part) || /[. ]$/u.test(part)
		|| /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part);
}

/** 只接受库内相对路径，拒绝隐藏目录、路径穿越、绝对路径与保留字符。 */
export function safeMemoryRelativePath(path: string): string | undefined {
	if (typeof path !== 'string' || !path || path.includes('\0') || path.includes('\\')) return undefined;
	if (path.startsWith('/') || posix.isAbsolute(path) || win32.isAbsolute(path)) return undefined;
	const trimmed = path.replace(/\/+$/u, '');
	const parts = trimmed.split('/');
	if (parts.some(unsafePart)) return undefined;
	if (parts.some(part => part.toLowerCase() === '.scribe-ai')) return undefined;
	const normalized = posix.normalize(trimmed);
	if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized !== trimmed) return undefined;
	return normalized;
}

export function validateMemoryRoot(root: string = DEFAULT_MEMORY_ROOT): string {
	const normalized = safeMemoryRelativePath(root);
	if (!normalized) throw new MemoryError('unsafe-path', '记忆根目录必须是安全的库内相对路径。');
	return normalized;
}

export function validateEntryId(id: string): string {
	if (typeof id !== 'string' || !ENTRY_ID_PATTERN.test(id)) throw new MemoryError('invalid', '记忆条目编号无效。');
	return id;
}

export function validateScope(scope: MemoryScope): MemoryScope {
	if (scope?.kind === 'global') return { kind: 'global' };
	if (scope?.kind === 'workspace' && WORKSPACE_SCOPE_ID_PATTERN.test(scope.workspaceId)) {
		return { kind: 'workspace', workspaceId: scope.workspaceId };
	}
	throw new MemoryError('invalid', '记忆范围无效。');
}

export function normalizeWorkspacePath(input: string): string {
	if (typeof input !== 'string' || !input.trim() || input.includes('\0')) throw new MemoryError('invalid', '工作区路径无效。');
	let path = input.trim().replace(/\\/gu, '/').normalize('NFC');
	if (win32.isAbsolute(input) && /^[a-z]:\//iu.test(path)) path = path[0]!.toUpperCase() + path.slice(1);
	path = posix.normalize(path).replace(/\/+$/u, '');
	if (!path) throw new MemoryError('invalid', '工作区路径无效。');
	return path;
}

/** 把工作区目录规范化为稳定范围 ID；只输出哈希，不暴露真实路径。 */
export function workspaceScopeId(workspacePath: string): string {
	const normalized = normalizeWorkspacePath(workspacePath);
	return 'ws-' + createHash('sha256').update('scribe-memory-workspace\0' + normalized).digest('hex').slice(0, 32);
}

export function workspaceScope(workspacePath: string): MemoryScope {
	return { kind: 'workspace', workspaceId: workspaceScopeId(workspacePath) };
}

/** 个人偏好固定在全局；项目决定与经验必须在工作区范围内。 */
export function assertCategoryScope(category: MemoryCategory, scope: MemoryScope): void {
	if (category === 'preference' && scope.kind !== 'global') {
		throw new MemoryError('invalid', '个人偏好必须保存在共享范围。');
	}
	if (category !== 'preference' && scope.kind !== 'workspace') {
		throw new MemoryError('invalid', '项目决定与经验必须保存在工作区范围。');
	}
}

export function scopeDirectory(scope: MemoryScope): string {
	const valid = validateScope(scope);
	return valid.kind === 'global' ? categoryFolders.preference : `工作区/${valid.workspaceId}`;
}

export function memoryEntryPath(memoryRoot: string, scope: MemoryScope, category: MemoryCategory, id: string): string {
	const root = validateMemoryRoot(memoryRoot);
	const validScope = validateScope(scope);
	assertCategoryScope(category, validScope);
	validateEntryId(id);
	if (category === 'preference') return `${root}/${categoryFolders.preference}/${id}.md`;
	return `${root}/${scopeDirectory(validScope)}/${categoryFolders[category]}/${id}.md`;
}

export interface ParsedMemoryLocation {
	scope: MemoryScope;
	category: MemoryCategory;
}

/** 根据路径反推范围与类别，用于外部移动、隔离与防越界校验。 */
export function parseMemoryPath(memoryRoot: string, path: string): ParsedMemoryLocation | undefined {
	const root = validateMemoryRoot(memoryRoot);
	const safe = safeMemoryRelativePath(path);
	if (!safe || !safe.startsWith(root + '/')) return undefined;
	const rest = safe.slice(root.length + 1).split('/');
	if (rest.length === 2 && rest[0] === categoryFolders.preference) {
		return { scope: { kind: 'global' }, category: 'preference' };
	}
	if (rest.length === 4 && rest[0] === '工作区' && WORKSPACE_SCOPE_ID_PATTERN.test(rest[1]!)) {
		const category = folderCategories.get(rest[2]!);
		if (category === 'decision' || category === 'experience') {
			return { scope: { kind: 'workspace', workspaceId: rest[1]! }, category };
		}
	}
	return undefined;
}

export function isWithinMemoryRoot(memoryRoot: string, path: string): boolean {
	const root = validateMemoryRoot(memoryRoot);
	const safe = safeMemoryRelativePath(path);
	return safe === root || (safe !== undefined && safe.startsWith(root + '/'));
}

/** 汇总当前与历史记忆根目录；无效配置被忽略，始终包含默认记忆目录。 */
export function normalizeMemoryRootList(input: { memoryRoot?: string; memoryRoots?: readonly string[] } = {}): string[] {
	const roots: string[] = [];
	const add = (raw: string | undefined): void => {
		if (typeof raw !== 'string' || !raw.trim()) return;
		try {
			const root = validateMemoryRoot(raw);
			if (!roots.includes(root)) roots.push(root);
		} catch { /* 配置损坏时忽略该项，避免排除规则失效。 */ }
	};
	if (input.memoryRoots !== undefined) for (const item of input.memoryRoots) add(item);
	add(input.memoryRoot);
	if (!roots.length) add(DEFAULT_MEMORY_ROOT);
	return roots;
}

/**
 * 普通知识库笔记索引的排除判定：记忆根目录（当前及历史）、隐藏目录以及私有元数据都不进入普通笔记索引。
 */
export function shouldExcludeMemoryFromNoteIndex(path: string, options: { memoryRoot?: string; memoryRoots?: readonly string[] } = {}): boolean {
	const roots = normalizeMemoryRootList(options);
	if (typeof path !== 'string' || !path) return true;
	const normalized = path.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
	if (!normalized) return true;
	const parts = normalized.split('/');
	if (parts.some(part => part.startsWith('.'))) return true;
	const lower = normalized.toLowerCase();
	if (lower === MEMORY_PRIVATE_DIRECTORY || lower.startsWith(MEMORY_PRIVATE_DIRECTORY + '/')) return true;
	return roots.some(root => normalized === root || normalized.startsWith(root + '/'));
}

/** 供扫描与增量索引直接接入的排除规则。 */
export function memoryIndexExclusion(options: { memoryRoot?: string; memoryRoots?: readonly string[] } = {}) {
	const roots = normalizeMemoryRootList(options);
	const excludeDirectories = [...roots];
	if (!excludeDirectories.includes(MEMORY_PRIVATE_DIRECTORY)) excludeDirectories.push(MEMORY_PRIVATE_DIRECTORY);
	return {
		excludeDirectories,
		excludeFiles: [] as string[],
		isExcluded: (path: string) => shouldExcludeMemoryFromNoteIndex(path, { memoryRoots: roots }),
	};
}
import { posix, win32 } from 'node:path';

export const DEFAULT_MEMORY_ROOT = 'Scribe 记忆';
const MEMORY_PRIVATE_DIRECTORY = '.scribe-ai/long-term-memory';

class MemoryError extends Error {
	constructor(public readonly code: 'invalid' | 'unsafe-path', message: string, public readonly details?: Record<string, unknown>) {
		super(message);
		this.name = 'MemoryError';
	}
}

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

export function normalizeWorkspacePath(input: string): string {
	if (typeof input !== 'string' || !input.trim() || input.includes('\0')) throw new MemoryError('invalid', '工作区路径无效。');
	let path = input.trim().replace(/\\/gu, '/').normalize('NFC');
	if (win32.isAbsolute(input) && /^[a-z]:\//iu.test(path)) path = path[0]!.toUpperCase() + path.slice(1);
	path = posix.normalize(path).replace(/\/+$/u, '');
	if (!path) throw new MemoryError('invalid', '工作区路径无效。');
	return path;
}

/** 汇总当前与历史记忆根目录；忽略无效配置，无有效值时回退到默认目录。 */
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

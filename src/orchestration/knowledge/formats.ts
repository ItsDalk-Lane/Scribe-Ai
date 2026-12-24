import { posix, win32 } from 'node:path';
import {
	DEFAULT_KNOWLEDGE_CATEGORIES,
	KNOWLEDGE_EXTENSIONS,
	type KnowledgeCategoryConfig,
	type KnowledgeDocumentKind,
} from './types';

/** 临时文件与系统垃圾文件名；不进入知识库。 */
const TEMP_NAMES = /^(?:~\$.*|~\$.*\..*|.*~|thumbs\.db|ehthumbs\.db|desktop\.ini)$/iu;
const TEMP_SUFFIXES = /\.(?:tmp|temp|swp|swo|part|crdownload)$/iu;

export function isTempFileName(name: string): boolean {
	return TEMP_NAMES.test(name) || TEMP_SUFFIXES.test(name);
}

export function isHiddenName(name: string): boolean {
	return name.startsWith('.');
}

/** 库内路径统一使用 /，拒绝绝对路径、反斜杠、空段、点段与控制字符。 */
export function normalizeVaultRelativePath(value: string): string | undefined {
	if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\')) return undefined;
	if (value.startsWith('/') || win32.isAbsolute(value) || /^[A-Za-z]:/u.test(value)) return undefined;
	const trimmed = value.replace(/\/+$/u, '');
	if (!trimmed) return undefined;
	const parts = trimmed.split('/');
	if (parts.some((part) => !part || part === '.' || part === '..')) return undefined;
	if (posix.normalize(trimmed) !== trimmed) return undefined;
	return trimmed;
}

export function normalizeDocumentPath(value: string): string {
	return normalizeVaultRelativePath(value) ?? (() => {
		throw new Error('无效的库内文档路径。');
	})();
}

/** 目录路径允许为空字符串以外的合法相对目录，也允许末尾带 /。 */
export function normalizeDirectoryPath(value: string): string | undefined {
	return normalizeVaultRelativePath(value);
}

export type KindResolution =
	| { kind: KnowledgeDocumentKind }
	| { reason: 'unsupported-format' | 'category-disabled' };

export function resolveDocumentKind(path: string, categories?: KnowledgeCategoryConfig): KindResolution {
	const lower = path.toLowerCase();
	for (const [kind, extensions] of Object.entries(KNOWLEDGE_EXTENSIONS) as [KnowledgeDocumentKind, readonly string[]][]) {
		if (extensions.some((extension) => lower.endsWith(extension))) {
			const configured = categories?.[kind] ?? DEFAULT_KNOWLEDGE_CATEGORIES[kind];
			return configured
				? { kind }
				: { reason: 'category-disabled' };
		}
	}
	return { reason: 'unsupported-format' };
}

export function documentKindForPath(path: string, categories?: KnowledgeCategoryConfig): KnowledgeDocumentKind | undefined {
	const resolved = resolveDocumentKind(path, categories);
	return 'kind' in resolved ? resolved.kind : undefined;
}

export function fileNameWithoutExtension(path: string): string {
	const name = path.slice(path.lastIndexOf('/') + 1);
	const dot = name.lastIndexOf('.');
	return dot > 0 ? name.slice(0, dot) : name;
}

export function directoryName(path: string): string {
	const index = path.lastIndexOf('/');
	return index < 0 ? '' : path.slice(0, index);
}

export function isPathWithinDirectory(path: string, directory: string): boolean {
	return path === directory || path.startsWith(directory + '/');
}

export function applyCategories(categories?: KnowledgeCategoryConfig): Required<KnowledgeCategoryConfig> {
	return { ...DEFAULT_KNOWLEDGE_CATEGORIES, ...categories };
}
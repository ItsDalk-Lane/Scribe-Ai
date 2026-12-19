import type { App, TFile } from 'obsidian';
import { maskMarkdownLiterals } from '../interaction/chatMedia';
import { isPublicVaultPath } from '../interaction/vaultSuggestions';

/** 快捷操作原地展开链接时，最多只再解析目标笔记内部嵌套的一层链接。 */
export const MAX_QUICK_LINK_NESTING = 1;

export interface QuickActionLinkResolver {
	resolveNote(linkTarget: string, sourcePath: string): { path: string } | undefined;
	readNote(path: string, signal?: AbortSignal): Promise<string | undefined>;
}

interface LinkMatch {
	start: number;
	end: number;
	target: string;
}

const WIKILINK_RE = /(?<!!)\[\[([^\]\r\n]+)\]\]/gu;
const MARKDOWN_LINK_RE = /(?<!!)(?<!\[)\[(?:\\.|[^\]\\\r\n])*\]\(\s*(?:<([^>\r\n]+)>|((?:\\.|[^()\s\\]|\([^()\r\n]*\))+))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?\s*\)(?!\[)/gu;
const EXTERNAL_SCHEME_RE = /^(?:[a-z][a-z\d+.-]*:|\/\/)/iu;

function decodeSafe(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function unescapeMarkdownTarget(value: string): string {
	return value.replace(/\\([\\()[\]])/gu, '$1');
}

function extractWikilinkTarget(inner: string): string | undefined {
	const barIndex = inner.search(/(?<!\\)\|/u);
	const raw = (barIndex >= 0 ? inner.slice(0, barIndex) : inner).replace(/\\\|/gu, '|').trim();
	const path = raw.split('#', 1)[0]?.trim() ?? '';
	return path || undefined;
}

function extractMarkdownLinkTarget(angle?: string, bare?: string): string | undefined {
	const raw = (angle ?? (bare ? unescapeMarkdownTarget(bare) : '')).trim();
	if (!raw || raw.startsWith('#') || EXTERNAL_SCHEME_RE.test(raw)) return undefined;
	const decoded = decodeSafe(raw);
	const path = decoded.split('#', 1)[0]?.trim() ?? '';
	if (!path || EXTERNAL_SCHEME_RE.test(path)) return undefined;
	return path;
}

function findLinks(text: string): LinkMatch[] {
	const masked = maskMarkdownLiterals(text);
	const rawMatches: LinkMatch[] = [];
	for (const match of masked.matchAll(WIKILINK_RE)) {
		if (match.index === undefined) continue;
		const target = extractWikilinkTarget(match[1] ?? '');
		if (target) rawMatches.push({ start: match.index, end: match.index + match[0].length, target });
	}
	for (const match of masked.matchAll(MARKDOWN_LINK_RE)) {
		if (match.index === undefined) continue;
		const target = extractMarkdownLinkTarget(match[1], match[2]);
		if (target) rawMatches.push({ start: match.index, end: match.index + match[0].length, target });
	}
	rawMatches.sort((a, b) => a.start - b.start || b.end - a.end);
	const nonOverlapping: LinkMatch[] = [];
	let cursor = 0;
	for (const item of rawMatches) {
		if (item.start < cursor) continue;
		nonOverlapping.push(item);
		cursor = item.end;
	}
	return nonOverlapping;
}

function isMarkdownFile(file: unknown): file is TFile {
	if (!file || typeof file !== 'object' || !('path' in file) || !('extension' in file)) return false;
	return typeof file.path === 'string' && typeof file.extension === 'string' && file.extension.toLowerCase() === 'md';
}

export function createObsidianLinkResolver(app: Pick<App, 'vault' | 'metadataCache'>): QuickActionLinkResolver {
	return {
		resolveNote(linkTarget, sourcePath) {
			const trimmed = linkTarget.replace(/^\/+/u, '').trim();
			if (!trimmed) return undefined;
			const dest = app.metadataCache.getFirstLinkpathDest(trimmed, sourcePath)
				?? (typeof app.vault.getFileByPath === 'function' ? app.vault.getFileByPath(trimmed) : null)
				?? (typeof app.vault.getFileByPath === 'function' && !/\.md$/iu.test(trimmed)
					? app.vault.getFileByPath(`${trimmed}.md`) : null);
			if (!isMarkdownFile(dest) || !isPublicVaultPath(app.vault, dest.path)) return undefined;
			return { path: dest.path };
		},
		async readNote(path, signal) {
			signal?.throwIfAborted();
			const file = app.vault.getAbstractFileByPath(path);
			if (!isMarkdownFile(file) || !isPublicVaultPath(app.vault, file.path)) return undefined;
			return typeof app.vault.cachedRead === 'function' ? app.vault.cachedRead(file) : app.vault.read(file);
		},
	};
}

/**
 * 将选区中的 `[[笔记]]`、`[[笔记|别名]]` 与本地 Markdown 链接原地替换为目标笔记全文。
 * 嵌套链接最多只再解析一层（depth 0 -> 目标笔记 A -> A 内嵌套链接 B；B 内链接保持原样）。
 */
export async function expandQuickActionLinks(
	text: string,
	sourcePath: string,
	resolver: QuickActionLinkResolver,
	signal?: AbortSignal,
	maxNestingDepth = MAX_QUICK_LINK_NESTING,
): Promise<string> {
	const cache = new Map<string, string | undefined>();
	const readCached = async (path: string): Promise<string | undefined> => {
		if (cache.has(path)) return cache.get(path);
		signal?.throwIfAborted();
		const content = await resolver.readNote(path, signal).catch((error: unknown) => {
			signal?.throwIfAborted();
			void error;
			return undefined;
		});
		cache.set(path, content);
		return content;
	};

	const expand = async (content: string, currentPath: string, depth: number, ancestors: ReadonlySet<string>): Promise<string> => {
		signal?.throwIfAborted();
		const matches = findLinks(content);
		if (!matches.length) return content;
		let result = '';
		let cursor = 0;
		for (const match of matches) {
			result += content.slice(cursor, match.start);
			const original = content.slice(match.start, match.end);
			const resolved = resolver.resolveNote(match.target, currentPath);
			const key = resolved?.path.toLowerCase();
			if (!resolved || !key || ancestors.has(key)) {
				result += original;
				cursor = match.end;
				continue;
			}
			const noteText = await readCached(resolved.path);
			if (noteText === undefined) {
				result += original;
				cursor = match.end;
				continue;
			}
			if (depth < maxNestingDepth) {
				const nextAncestors = new Set(ancestors);
				nextAncestors.add(key);
				result += await expand(noteText, resolved.path, depth + 1, nextAncestors);
			} else {
				result += noteText;
			}
			cursor = match.end;
		}
		result += content.slice(cursor);
		return result;
	};

	const initialAncestors = sourcePath ? new Set([sourcePath.toLowerCase()]) : new Set<string>();
	return expand(text, sourcePath, 0, initialAncestors);
}

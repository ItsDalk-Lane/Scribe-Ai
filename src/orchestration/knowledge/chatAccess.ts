import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { NoteRef } from '../../types';
import { SCRIBE_DATA_DIRECTORY } from '../storage/paths';
import { shouldExcludeMemoryFromNoteIndex } from '../settings/memoryPaths';
import { withinWorkspace } from '../workspace';
import { isPathWithinDirectory, normalizeVaultRelativePath, resolveDocumentKind } from './formats';
import type { KnowledgeRetrievalAccess } from './retrieval';

export interface KnowledgeAccessOptions {
	root: string;
	configDir?: string;
	/** 目录工作区的绝对路径；只有目录工作区需要额外限制到这里。 */
	workspacePath?: string;
	/** 相对引用解析的基准目录，通常是任务 cwd/工作区；缺省用库根。 */
	referenceRoot?: string;
	/** 本轮显式引用；带行区间的引用只允许这些行，不能扩大成整篇。 */
	currentRefs?: readonly NoteRef[];
	/** 普通对话历史轮次仍生效的附件引用；优先级低于本轮引用。 */
	historyRefs?: readonly NoteRef[];
	/** 当前与历史记忆根目录；记忆内容永远不通过知识库读取接口展开。 */
	memoryRoots?: readonly string[];
}

export interface VaultPathResolution {
	/** 库内规范相对路径（存在时按真实路径归一）。 */
	relative: string;
	/** 规范化后的逻辑绝对路径。 */
	absolute: string;
	/** 真实路径；文件不存在时退化为逐段解析祖先后的绝对路径。 */
	realAbsolute: string;
	/** 逻辑路径与真实路径是否不同（路径中含符号链接）。 */
	symlinked: boolean;
}

function canonical(path: string): string {
	try { return realpathSync(path); } catch { return path; }
}

function canonicalLoose(path: string): string | undefined {
	try { return realpathSync(path); }
	catch (error) {
		const code = error instanceof Error && 'code' in error ? error.code : undefined;
		if (code !== 'ENOENT') return undefined;
		const parent = dirname(path);
		if (parent === path) return undefined;
		const parentReal = canonicalLoose(parent);
		return parentReal === undefined ? undefined : resolve(parentReal, basename(path));
	}
}

function relativeToRoots(rootAbs: string, rootReal: string, absolute: string): string | undefined {
	for (const base of rootAbs === rootReal ? [rootAbs] : [rootAbs, rootReal]) {
		if (!withinWorkspace(base, absolute)) continue;
		const normalized = normalizeVaultRelativePath(relative(base, absolute).split(sep).join('/'));
		if (normalized) return normalized;
	}
	return undefined;
}

/**
 * 把绝对路径、./ 前缀、重复斜杠、反斜杠与点段等引用安全归一到库内规范相对路径。
 * 逃出库根、无法解析或符号链接指向库外的路径返回 undefined。
 */
export function resolveVaultPath(root: string, value: string, base?: string): VaultPathResolution | undefined {
	if (typeof value !== 'string' || !value || value.includes('\0')) return undefined;
	const rootAbs = resolve(root);
	const rootReal = canonical(rootAbs);
	const unified = value.replace(/\\/gu, '/');
	if (process.platform !== 'win32' && /^[A-Za-z]:\//u.test(unified)) return undefined;
	const lexical = isAbsolute(unified) ? resolve(unified) : resolve(resolve(base ?? rootAbs), unified);
	const lexicalRelative = relativeToRoots(rootAbs, rootReal, lexical);
	if (!lexicalRelative) return undefined;
	let realAbsolute: string;
	try {
		realAbsolute = realpathSync(lexical);
	} catch (error) {
		const code = error instanceof Error && 'code' in error ? error.code : undefined;
		if (code !== 'ENOENT') return undefined;
		let info: ReturnType<typeof lstatSync> | undefined;
		try { info = lstatSync(lexical); } catch { info = undefined; }
		if (info?.isSymbolicLink()) return undefined;
		const resolved = canonicalLoose(lexical);
		if (!resolved) return undefined;
		realAbsolute = resolved;
	}
	const realRelative = relativeToRoots(rootAbs, rootReal, realAbsolute);
	if (!realRelative) return undefined;
	return {
		relative: realRelative,
		absolute: lexical,
		realAbsolute,
		symlinked: realRelative !== lexicalRelative,
	};
}

type RefState = 'none' | 'lines' | 'full';

function refsState(root: string, referenceRoot: string | undefined, refs: readonly NoteRef[] | undefined, documentPath: string): RefState {
	let lines = false;
	let full = false;
	const base = referenceRoot ?? root;
	for (const ref of refs ?? []) {
		if (ref.pastedImage) continue;
		const resolved = resolveVaultPath(root, ref.path, base);
		if (!resolved) continue;
		const matches = ref.kind === 'folder'
			? isPathWithinDirectory(documentPath, resolved.relative)
			: resolved.relative === documentPath;
		if (!matches) continue;
		if (ref.lines) lines = true;
		else full = true;
	}
	// 显式行限制优先于同文档的整篇或目录引用，不能被更大范围覆盖或扩大。
	return lines ? 'lines' : full ? 'full' : 'none';
}

/**
 * 本地知识库检索的共享路径判定：仅限五类公开文档、当前库根/工作区、排除私有与配置目录，
 * 并让本轮显式行区间优先于历史附件。调用端与界面工具卡片都走这里，避免权限结论分歧。
 */
export function knowledgeDocumentAllowed(options: KnowledgeAccessOptions, candidate: string): boolean {
	if (!options.root) return false;
	const root = resolve(options.root);
	const document = resolveVaultPath(root, candidate);
	if (!document || document.symlinked) return false;
	const documentPath = document.relative;
	if ('reason' in resolveDocumentKind(documentPath)) return false;
	if (shouldExcludeMemoryFromNoteIndex(documentPath, options.memoryRoots ? { memoryRoots: options.memoryRoots } : {})) return false;
	if (documentPath.split('/').some((part) => part.startsWith('.'))) return false;
	// 统一按库内规范相对路径还原逻辑/真实地址，兼容库根本身带符号链接的情况。
	const logical = resolve(root, documentPath);
	const actual = canonical(logical);
	if (!withinWorkspace(root, logical) || !withinWorkspace(canonical(root), actual)) return false;
	const protectedBases = new Set([resolve(root, SCRIBE_DATA_DIRECTORY)]);
	if (options.configDir) protectedBases.add(resolve(root, options.configDir));
	for (const base of protectedBases) {
		for (const target of [base, canonical(base)]) {
			if (withinWorkspace(target, logical) || withinWorkspace(target, actual)) return false;
		}
	}
	if (options.workspacePath) {
		const workspace = resolve(options.workspacePath);
		if (!withinWorkspace(workspace, logical) && !withinWorkspace(workspace, actual)) return false;
	}
	const current = refsState(root, options.referenceRoot, options.currentRefs, documentPath);
	if (current === 'lines') return false;
	if (current === 'full') return true;
	return refsState(root, options.referenceRoot, options.historyRefs, documentPath) !== 'lines';
}

export function createKnowledgeAccess(options: KnowledgeAccessOptions): KnowledgeRetrievalAccess {
	return { canRead: (documentPath) => knowledgeDocumentAllowed(options, documentPath) };
}

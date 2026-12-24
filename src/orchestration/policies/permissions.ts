import { backupToolName, deleteToolName, restoreToolName } from '../../tools/backupTools';
import { skillWriteProtected } from '../../skills/library/writeProtection';
import { privateProjectPath } from '../workspace';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { CommandScope, ExecutionMode, NoteRef, PermissionPolicy } from '../../types';
import { commandRule } from '../../tools/support/commandApproval';
import { knowledgeDocumentAllowed } from '../knowledge/chatAccess';
import { scribeDataRoot } from '../storage/paths';

function includesPath(root: string, target: string): boolean {
	// 只在两个路径都已规范且使用 POSIX 分隔符时直接比较，目录边界必须完整。
	if (process.platform !== 'win32' && isNormalizedAbsolutePath(root) && isNormalizedAbsolutePath(target)) {
		return target === root || (target[root.length] === '/' && target.startsWith(root));
	}
	const child = relative(root, target);
	return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

// 重复分隔符、单独的点或双点、末尾斜杠（含根目录）交给系统路径运算。
const unnormalizedSegment = /\/(?:\/|\.{1,2}(?:\/|$)|$)/u;

function isNormalizedAbsolutePath(path: string): boolean {
	return path.startsWith('/') && !unnormalizedSegment.test(path);
}

function exactFileTarget(path: string): string | undefined {
	// Windows 的盘符与大小写仍由 relative 判断。POSIX 仅对已经规范的绝对路径省去第二次规范化。
	if (process.platform === 'win32') return;
	return isNormalizedAbsolutePath(path) ? path : resolve(path);
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function canonicalPath(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if (!isMissing(error)) throw error;
		const parent = dirname(path);
		if (parent === path) throw error;
		return resolve(await canonicalPath(parent), relative(parent, path));
	}
}

export type ApprovedCommandLookup = (cwd: string, command: string, scope: CommandScope) => boolean;

export async function createPermissionPolicy(
	cwd: string, configDir: string, refs: NoteRef[], toolsEnabled: () => boolean = () => true,
	mode?: ExecutionMode | (() => ExecutionMode | undefined), allowConfigReferences = true,
	approvedCommand?: ApprovedCommandLookup,
	viewsDirectory?: string,
	referencesOnly = false,
	storageRoot?: string,
): Promise<PermissionPolicy> {
	const vaultRoot = await realpath(storageRoot ?? cwd);
	// 逻辑根与真实根常为同一路径。只合并逐字相同的根，保留符号链接、大小写和不同工作区的独立检查。
	const distinctRoots = (logical: string, actual: string) => logical === actual ? [logical] : [logical, actual];
	const roots = distinctRoots(cwd, !storageRoot || storageRoot === cwd ? vaultRoot : await realpath(cwd));
	const vaultRoots = distinctRoots(storageRoot ?? cwd, vaultRoot);
	const protectedRoots = vaultRoots.map((root) => resolve(root, configDir));
	const actualConfigRoot = await canonicalPath(resolve(vaultRoot, configDir));
	if (!protectedRoots.includes(actualConfigRoot)) protectedRoots.push(actualConfigRoot);
	const privateRoots = vaultRoots.map(scribeDataRoot);
	const actualPrivateRoot = await canonicalPath(scribeDataRoot(vaultRoot));
	if (!privateRoots.includes(actualPrivateRoot) && !includesPath(actualPrivateRoot, vaultRoot)) privateRoots.push(actualPrivateRoot);
	const viewRoot = viewsDirectory && resolve(viewsDirectory);
	const allowedViewRoots = viewRoot
		? distinctRoots(viewRoot, await canonicalPath(viewRoot)).filter((candidate) =>
			privateRoots.some((root) => includesPath(root, candidate) && candidate !== root))
		: [];
	const inVault = (path: string) => roots.some((root) => includesPath(root, path));
	const knowledgeRoot = storageRoot ?? cwd;
	const knowledgeWorkspace = storageRoot && resolve(cwd) !== resolve(knowledgeRoot) ? cwd : undefined;
	type Grant = { ref: NoteRef; path: string; real?: string };
	const explicit: Grant[] = [];
	// 同一引用可以出现多次，保留每一次的真实路径解析和原有先后顺序。
	async function collect(ref: NoteRef, index: number) {
		const path = resolve(cwd, ref.path);
		const external = isAbsolute(ref.path);
		if (!external && !inVault(path)) return;
		const canonical = await canonicalPath(path);
		if (!external && canonical !== path && !inVault(canonical)) return;
		explicit[index] = canonical === path ? { ref, path } : { ref, path, real: canonical };
	}
	if (refs.length === 1) await collect(refs[0]!, 0);
	else if (refs.length) {
		let next = 0;
		async function worker() {
			while (next < refs.length) {
				const index = next++;
				await collect(refs[index]!, index);
			}
		}
		await Promise.all(Array.from({ length: Math.min(8, refs.length) }, worker));
		let used = 0;
		for (const grant of explicit) if (grant) explicit[used++] = grant;
		explicit.length = used;
	}
	const currentMode = typeof mode === 'function' ? mode : () => mode;

	let lookups = 0;
	let exactFiles = false;
	// 按需遍历命中项，读、写和行范围各自决定何时结束。权限结果不跨调用保留。
	function anyReference(path: string, accept: (grant: Grant) => boolean): boolean {
		if (!explicit.length) return false;
		const target = exactFileTarget(path);
		if (target !== undefined && explicit.length > 1 && ++lookups === 8) {
			exactFiles = explicit.every(({ ref, real }) => ref.kind !== 'folder' && real === undefined);
			if (exactFiles) explicit.sort((a, b) => a.path < b.path ? -1 : a.path === b.path ? 0 : 1);
		}
		if (exactFiles && target !== undefined) {
			let low = 0, high = explicit.length;
			while (low < high) {
				const middle = Math.floor((low + high) / 2);
				if (explicit[middle]!.path < target) low = middle + 1;
				else high = middle;
			}
			while (explicit[low]?.path === target) if (accept(explicit[low++]!)) return true;
			return false;
		}
		const matches = (source: string, folder: boolean) => folder ? includesPath(source, path)
			: target === undefined ? relative(source, path) === '' : source === target;
		for (const grant of explicit) {
			const folder = grant.ref.kind === 'folder';
			if ((matches(grant.path, folder) || (grant.real !== undefined && matches(grant.real, folder))) && accept(grant)) return true;
		}
		return false;
	}
	const pathKey = (path: string) => process.platform === 'darwin' || process.platform === 'win32' ? path.toLowerCase() : path;
	// 只预先处理政策中固定的根。每次调用仍按当前执行模式和目标重新判断。
	const configKeys = protectedRoots.map(pathKey);
	const privateKeys = privateRoots.map(pathKey);
	const skillKeys = privateKeys.map(root => resolve(root, 'skills'));
	const viewKeys = allowedViewRoots.map(pathKey);
	const under = (roots: string[], target: string) => roots.some(root => includesPath(root, target));
	const isProtected = (path: string) => under(configKeys, pathKey(path));
	const isScribePrivate = (path: string, forWrite = false) => {
		if (storageRoot && privateProjectPath(path) && !under(privateRoots, path)) return true;
		const target = pathKey(path);
		return privateKeys.some((base, i) => target === base ? forWrite
			: includesPath(base, target) && !includesPath(skillKeys[i]!, target) && !under(viewKeys, target));
	};

	function access(path: string, forWrite: boolean): boolean {
		const executionMode = currentMode();
		if (executionMode !== 'full-access' && isScribePrivate(path, forWrite)) return false;
		const protectedPath = isProtected(path);
		if (!allowConfigReferences && protectedPath) return false;
		if (forWrite && executionMode !== 'full-access' && vaultRoots.some((root) =>
			includesPath(root, path) && skillWriteProtected(vaultRoot, resolve(vaultRoot, relative(root, path))))) return false;
		if (referencesOnly) return !forWrite && !protectedPath
			&& !under(privateKeys, pathKey(path)) && anyReference(path, () => true);
		const general = executionMode === 'full-access' || (!protectedPath && (inVault(path) || (executionMode === 'ask' && !forWrite)));
		// 行授权限制写入和可读行范围。已可读的普通路径无需在这里再找一次授权，交付时仍查行范围。
		if (!forWrite && general) return true;
		let hasLineRange = false;
		const granted = anyReference(path, ({ ref, path: source, real }) => {
			if (ref.lines) {
				hasLineRange = true;
				if (forWrite) return false;
			}
			return executionMode === 'full-access' || !protectedPath || isProtected(source) || (real !== undefined && isProtected(real));
		});
		return granted || (!hasLineRange && general);
	}

	return {
		get executionMode() { return currentMode(); },
		canRequestPath: (path, operation) => {
			const executionMode = currentMode();
			return Boolean(executionMode && executionMode !== 'full-access' && (operation === 'write' || executionMode === 'auto-review')
				&& !inVault(path) && !isProtected(path) && !isScribePrivate(path, operation === 'write')
				&& !anyReference(path, ({ ref }) => Boolean(ref.lines)));
		},
		canRead: (path) => access(path, false),
		// A dialog cannot open arbitrary files. The opt-in retrieval service may only
		// select public Markdown in the current workspace, subject to explicit line limits.
		canRetrieveNote: (path) => /\.md$/iu.test(path) && inVault(path) && !isProtected(path)
			&& !under(privateKeys, pathKey(path)) && (referencesOnly || access(path, false)),
		// 知识库检索权限独立于文件读取权限，覆盖五类公开文档并遵守显式行区间限制。
		canRetrieveKnowledge: (path) => knowledgeDocumentAllowed({
			root: knowledgeRoot,
			...(configDir ? { configDir } : {}),
			...(knowledgeWorkspace ? { workspacePath: knowledgeWorkspace } : {}),
			referenceRoot: cwd,
			currentRefs: refs,
		}, path),
		readLines: (path) => {
			if (!explicit.length) return;
			let first: NoteRef['lines'];
			const full = anyReference(path, ({ ref }) => {
				if (!ref.lines) return true;
				first ??= ref.lines;
				return false;
			});
			return full ? undefined : first;
		},
		canWrite: (path) => access(path, true),
		canCallTool: ({ name }) => toolsEnabled()
			&& (currentMode() === 'full-access' || (name !== backupToolName && name !== deleteToolName && name !== restoreToolName)),
		canSendOutbound: () => true,
		isPreApproved(approval) {
			const rule = commandRule(approval);
			return !!rule && rule.workspace === (storageRoot ? cwd : undefined)
				&& approvedCommand?.(rule.cwd, rule.command, rule.scope) === true;
		},
	};
}

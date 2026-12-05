import { backupToolName, deleteToolName, restoreToolName } from '../../tools/backupTools';
import { skillWriteProtected } from '../../skills/library/writeProtection';
import { privateProjectPath } from '../workspace';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { ExecutionMode, NoteRef, PermissionPolicy } from '../../types';
import { scribeDataPaths } from '../storage/paths';

function includesPath(root: string, target: string): boolean {
	const child = relative(root, target);
	return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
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

export async function createPermissionPolicy(
	cwd: string, configDir: string, refs: NoteRef[], toolsEnabled: () => boolean = () => true,
	mode?: ExecutionMode | (() => ExecutionMode | undefined), allowConfigReferences = true,
	approvedCommand?: (cwd: string, command: string) => boolean,
	viewsDirectory?: string,
	referencesOnly = false,
	storageRoot?: string,
): Promise<PermissionPolicy> {
	const vaultRoot = await realpath(storageRoot ?? cwd);
	const roots = [cwd, await realpath(cwd)];
	const vaultRoots = [storageRoot ?? cwd, vaultRoot];
	const protectedRoots = vaultRoots.map((root) => resolve(root, configDir));
	protectedRoots.push(await canonicalPath(resolve(vaultRoot, configDir)));
	const privateRoots = vaultRoots.map((root) => scribeDataPaths(root).root);
	const actualPrivateRoot = await canonicalPath(scribeDataPaths(vaultRoot).root);
	if (!includesPath(actualPrivateRoot, vaultRoot)) privateRoots.push(actualPrivateRoot);
	const allowedViewRoots = viewsDirectory
		? [resolve(viewsDirectory), await canonicalPath(resolve(viewsDirectory))].filter((candidate) =>
			privateRoots.some((root) => includesPath(root, candidate) && candidate !== root))
		: [];
	const inVault = (path: string) => roots.some((root) => includesPath(root, path));
	const explicit = (await Promise.all(refs.map(async (ref) => {
		const path = resolve(cwd, ref.path);
		const external = isAbsolute(ref.path);
		if (!external && !inVault(path)) return;
		const canonical = await canonicalPath(path);
		if (!external && !inVault(canonical)) return;
		return { ref, paths: [path, canonical] };
	}))).filter((entry) => entry !== undefined);
	const currentMode = typeof mode === 'function' ? mode : () => mode;

	const matchingReferences = (path: string) => explicit.filter(({ ref, paths }) => paths.some((item) => (
			ref.kind === 'folder' ? includesPath(item, path) : relative(item, path) === ''
	)));
	const pathKey = (path: string) => process.platform === 'darwin' || process.platform === 'win32' ? path.toLowerCase() : path;
	const isProtected = (path: string) => protectedRoots.some((root) => includesPath(pathKey(root), pathKey(path)));
	const isAllowedViewPath = (path: string) => allowedViewRoots.some((root) => includesPath(pathKey(root), pathKey(path)));
	const isScribePrivate = (path: string, forWrite = false) => Boolean(storageRoot && privateProjectPath(path)
		&& !privateRoots.some((root) => includesPath(root, path))) || privateRoots.some((root) => {
		const target = pathKey(path);
		const base = pathKey(root);
		if (target === base) return forWrite;
		return includesPath(base, target) && !includesPath(resolve(base, 'skills'), target) && !isAllowedViewPath(path);
	});

	function access(path: string, forWrite: boolean): boolean {
		const executionMode = currentMode();
		if (executionMode !== 'full-access' && isScribePrivate(path, forWrite)) return false;
		if (!allowConfigReferences && isProtected(path)) return false;
		if (forWrite && executionMode !== 'full-access' && vaultRoots.some((root) =>
			includesPath(root, path) && skillWriteProtected(vaultRoot, resolve(vaultRoot, relative(root, path))))) return false;
		const matches = matchingReferences(path);
		if (referencesOnly) return !forWrite && !isProtected(path)
			&& !privateRoots.some((root) => includesPath(pathKey(root), pathKey(path))) && matches.length > 0;
		if (matches.some(({ ref, paths }) => !ref.lines && (
				executionMode === 'full-access' || !isProtected(path) || paths.some(isProtected)
		))) return true;
		if (matches.some(({ ref }) => ref.lines)) {
			return !forWrite && matches.some(({ paths }) => executionMode === 'full-access' || !isProtected(path) || paths.some(isProtected));
		}
		return executionMode === 'full-access' || (!isProtected(path) && (inVault(path) || (executionMode === 'ask' && !forWrite)));
	}

	return {
		get executionMode() { return currentMode(); },
		canRequestPath: (path, operation) => {
			const executionMode = currentMode();
			return Boolean(executionMode && executionMode !== 'full-access' && (operation === 'write' || executionMode === 'auto-review')
				&& !inVault(path) && !isProtected(path) && !isScribePrivate(path, operation === 'write')
				&& !matchingReferences(path).some(({ ref }) => ref.lines));
		},
		canRead: (path) => access(path, false),
		readLines: (path) => {
			const matches = matchingReferences(path);
			return matches.some(({ ref }) => !ref.lines) ? undefined : matches[0]?.ref.lines;
		},
		canWrite: (path) => access(path, true),
		canCallTool: ({ name }) => toolsEnabled()
			&& (currentMode() === 'full-access' || (name !== backupToolName && name !== deleteToolName && name !== restoreToolName)),
		canSendOutbound: () => true,
		isPreApproved: (approval) => (approval.kind === 'shell' || approval.kind === 'vault-shell')
			&& approval.after !== undefined && approvedCommand?.(approval.target, approval.after) === true,
	};
}

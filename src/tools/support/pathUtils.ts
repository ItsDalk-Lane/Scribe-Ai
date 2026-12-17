import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, posix, relative, resolve, sep, win32 } from 'node:path';
import type { ToolContext } from '../../types';
import { isScribeCacheOutput, scribeDataPaths } from '../../orchestration/storage/paths';

export interface ResolvedToolPath {
	requestedPath: string;
	absolutePath: string;
	vaultPath?: string;
	requestedVaultPath?: string;
	displayPath: string;
	stat?: Stats;
	requiresApproval?: boolean;
	cacheOutput?: true;
}

export function fileVersion({ stat }: ResolvedToolPath): string | undefined {
	if (!stat?.isFile() || stat.ino <= 0) return;
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

/** 目录范围按路径段判断，避免同名前缀混入。 */
function relativeWithin(directory: string, target: string): string | undefined {
	const suffix = relative(directory, target);
	return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`) ? suffix : undefined;
}

export function isWithinPath(directory: string, target: string): boolean {
	return relativeWithin(directory, target) !== undefined;
}

function vaultRelative(directory: string, target: string) {
	const suffix = relativeWithin(directory, target);
	return sep === '/' ? suffix : suffix?.split(sep).join('/');
}

export function normalizeVaultRelativePath(path: string): string | undefined {
	if (!path.trim() || path.includes('\0') || isAbsolute(path) || win32.isAbsolute(path)) return;
	const normalized = posix.normalize(path).replace(/\/$/u, '');
	if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return;
	return normalized;
}

export function toolAbsolutePath(cwd: string, input: string): string {
	if (!input.trim() || input.includes('\0')) throw new Error('文件路径无效。');
	if (process.platform === 'win32') {
		const windowsPath = input.replace(/\//g, '\\');
		if (/^\\\\[?.]\\/.test(windowsPath) || /^[A-Za-z]:(?!\\)/.test(windowsPath)
			|| windowsPath.replace(/^[A-Za-z]:/, '').includes(':')
			|| windowsPath.split('\\').some((part) => part !== '.' && part !== '..'
				&& (/[. ]$/.test(part) || /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(part)))) {
			throw new Error('文件路径无效。');
		}
	}
	return resolve(cwd, input);
}

/** 同时检查传入路径和实际地址，避免链接把操作带出授权范围。 */
export async function resolveToolPath(
	ctx: Pick<ToolContext, 'cwd' | 'signal' | 'permissions' | 'task' | 'subagentId' | 'vaultRoot' | 'checkWorkspace'>,
	input: string,
	operation: 'read' | 'write',
	options?: { allowMissing?: boolean; requestApproval?: boolean; approvedRoot?: string; readCache?: boolean },
): Promise<ResolvedToolPath> {
	ctx.signal.throwIfAborted();
	await ctx.checkWorkspace?.();
	const requestedPath = toolAbsolutePath(ctx.cwd, input);
	const canonicalVault = await realpath(ctx.cwd);
	const generic = ctx.task.request.workspace?.mode === 'directory';
	const storage = ctx.vaultRoot ?? ctx.cwd;
	let actualStorage = canonicalVault;
	let cacheVault: string | undefined;
	if (operation === 'read' && options?.readCache && !ctx.task.request.intent
		&& ctx.task.request.conversationKind !== 'dialog' && ctx.permissions.executionMode !== 'full-access') {
		if (generic && storage !== ctx.cwd) actualStorage = await realpath(storage);
		const matches = (root: string) => {
			const { conversations, cache } = scribeDataPaths(root);
			const { conversationId } = ctx.task.request;
			return isScribeCacheOutput(conversations, requestedPath, conversationId, ctx.subagentId)
				|| isScribeCacheOutput(cache, requestedPath, conversationId, ctx.subagentId);
		};
		if (matches(storage)) cacheVault = storage;
		else if (storage !== actualStorage && matches(actualStorage)) cacheVault = actualStorage;
	}
	// 缓存只按当前对话显示的完整文件路径读取，不授予整个目录的访问权限。
	const cachePath = cacheVault && resolve(actualStorage, relative(cacheVault, requestedPath));
	const canonicalRelative = vaultRelative(canonicalVault, requestedPath);
	const requestedVaultPath = canonicalRelative ?? (canonicalVault === ctx.cwd ? undefined : vaultRelative(ctx.cwd, requestedPath));
	const limited = ctx.task.request.conversationKind === 'dialog' || ctx.permissions.executionMode === 'ask' || ctx.permissions.executionMode === 'auto-review';
	const checkLinkScope = (target: string) => {
		// 同一串绝对路径的相对位置不变。真实路径及其当前权限仍在异步解析后重新核对。
		if (!limited || target === requestedPath) return;
		const inScope = isWithinPath(canonicalVault, target) || (canonicalVault !== ctx.cwd && isWithinPath(ctx.cwd, target));
		if ((requestedVaultPath !== undefined) !== inScope) {
			throw new Error(generic ? '链接不能跨越工作区边界。请直接指定目标路径。' : '链接不能跨越笔记库边界。请直接指定目标路径。');
		}
	};
	let requiresApproval = false;
	const checkPermission = (target: string) => {
		const allowed = operation === 'read' ? ctx.permissions.canRead(target) : ctx.permissions.canWrite(target);
		if (allowed) return;
		if ((options?.requestApproval || (options?.approvedRoot && isWithinPath(options.approvedRoot, target)))
			&& ctx.permissions.canRequestPath?.(target, operation)) {
			requiresApproval = true;
			return;
		}
		throw new Error('此路径未包含在本次任务授权的资料中。');
	};
	if (!cachePath) checkPermission(requestedPath);
	let absolutePath: string;
	let fileStat: Stats | undefined;
	try {
		absolutePath = await realpath(requestedPath);
		if (cachePath) {
			if (relative(cachePath, absolutePath) !== '') throw new Error('缓存文件的位置已变化。');
		} else {
			checkLinkScope(absolutePath);
			checkPermission(absolutePath);
		}
		fileStat = await stat(absolutePath);
		if (cachePath && (!fileStat.isFile() || fileStat.nlink !== 1)) throw new Error('缓存文件的位置无效。');
	} catch (error) {
		if (!hasFileErrorCode(error, 'ENOENT')) throw error;
		if (!options?.allowMissing) throw new Error('指定的文件或文件夹不存在。');
		const existing = await lstat(requestedPath).catch((failure: unknown) => {
			if (!hasFileErrorCode(failure, 'ENOENT')) throw failure;
			return undefined;
		});
		if (existing) throw new Error('目标已存在或指向不存在的位置。');
		const parent = await realpath(dirname(requestedPath)).catch((failure: unknown) => {
			if (hasFileErrorCode(failure, 'ENOENT')) throw new Error('父目录不存在。写文件不会自动建目录。若用户未指定该子目录，可直接在获准的已有目录中使用文件名前缀。');
			throw failure;
		});
		absolutePath = resolve(parent, basename(requestedPath));
		checkLinkScope(absolutePath);
		checkPermission(absolutePath);
	}
	if (operation === 'write' && fileStat?.isFile() && fileStat.nlink > 1) {
		throw new Error('此文件有多个硬链接，无法单独修改这个位置。');
	}
	ctx.signal.throwIfAborted();
	const vaultPath = absolutePath === requestedPath ? canonicalRelative : vaultRelative(canonicalVault, absolutePath);
	return { requestedPath, absolutePath, requestedVaultPath, vaultPath, displayPath: vaultPath || absolutePath, stat: fileStat, requiresApproval,
		...(cachePath && { cacheOutput: true }) };
}

export async function recheckToolPath(
	ctx: ToolContext, path: ResolvedToolPath, operation: 'read' | 'write', options?: { allowMissing?: boolean },
): Promise<ResolvedToolPath> {
	const current = await resolveToolPath(ctx, path.requestedPath, operation, {
		...options, requestApproval: path.requiresApproval, readCache: path.cacheOutput,
	});
	if (current.absolutePath !== path.absolutePath || current.stat?.ino !== path.stat?.ino || current.stat?.dev !== path.stat?.dev) {
		throw new Error('文件或文件夹的位置或状态已变化，请重新确认。');
	}
	return current;
}

export async function openToolFile(path: ResolvedToolPath) {
	const file = await open(path.absolutePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const current = await file.stat();
		if (!current.isFile() || current.ino !== path.stat?.ino || current.dev !== path.stat?.dev
			|| (path.cacheOutput && current.nlink !== 1)) {
			throw new Error('文件位置或状态已变化，请重新确认。');
		}
		return { file, size: current.size };
	} catch (error) {
		await file.close();
		throw error;
	}
}

export function hasFileErrorCode(error: unknown, code: string): boolean {
	return error instanceof Error && 'code' in error && error.code === code;
}

export function authorizedLineRange(ctx: ToolContext, path: ResolvedToolPath): [number, number] | undefined {
	if (ctx.permissions.readLines) {
		const actual = ctx.permissions.readLines(path.absolutePath);
		if (path.requestedPath === path.absolutePath) return actual;
		const requested = ctx.permissions.readLines(path.requestedPath);
		if (!requested) return actual;
		if (!actual) return requested;
		return [Math.max(actual[0], requested[0]), Math.min(actual[1], requested[1])];
	}
	const needsRelative = (value: string) => process.platform === 'win32' || !value.startsWith('/') || /\/(?:\/|\.{1,2}(?:\/|$)|$)/u.test(value);
	const requested = needsRelative(path.requestedPath);
	const actual = path.absolutePath !== path.requestedPath && needsRelative(path.absolutePath);
	let lines: [number, number] | undefined;
	for (const ref of ctx.task.request.refs) {
		const allowed = resolve(ctx.cwd, ref.path);
		if (ref.kind === 'folder' && (isWithinPath(allowed, path.requestedPath) || isWithinPath(allowed, path.absolutePath))) {
			return undefined;
		}
		if (ref.kind !== 'folder' && (allowed === path.requestedPath || allowed === path.absolutePath
			|| (requested && relative(allowed, path.requestedPath) === '') || (actual && relative(allowed, path.absolutePath) === ''))) {
			if (!ref.lines) return undefined;
			lines ??= ref.lines;
		}
	}
	return lines;
}

/** 等待正文、规则或其他结果后再判断当前授权，不复用开始读取时的放行结论。 */
export function assertReadAccess(ctx: ToolContext, path: ResolvedToolPath, from?: number, to?: number) {
	ctx.signal.throwIfAborted();
	if (path.cacheOutput) return;
	const allowed = (target: string) => ctx.permissions.canRead(target)
		|| (path.requiresApproval && ctx.permissions.canRequestPath?.(target, 'read'));
	const range = from === undefined ? undefined : authorizedLineRange(ctx, path);
	if (!allowed(path.absolutePath) || (path.requestedPath !== path.absolutePath && !allowed(path.requestedPath))
		|| (range && from !== undefined && (from < range[0] || (to ?? Infinity) > range[1]))) {
		throw new Error('读取期间文件或行范围的授权已变化，请按当前权限重新读取。');
	}
}

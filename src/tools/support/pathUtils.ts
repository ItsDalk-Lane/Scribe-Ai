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

export function sameVersion(now: Stats, before: Stats): boolean {
	return now.isFile() && now.nlink === 1 && now.dev === before.dev && now.ino === before.ino
		&& now.size === before.size && now.mtimeMs === before.mtimeMs && now.ctimeMs === before.ctimeMs;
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
	if (!input.trim() || input.includes('\0')) throw new Error('Invalid file path.');
	if (process.platform === 'win32') {
		const windowsPath = input.replace(/\//g, '\\');
		if (/^\\\\[?.]\\/.test(windowsPath) || /^[A-Za-z]:(?!\\)/.test(windowsPath)
			|| windowsPath.replace(/^[A-Za-z]:/, '').includes(':')
			|| windowsPath.split('\\').some((part) => part !== '.' && part !== '..'
				&& (/[. ]$/.test(part) || /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(part)))) {
			throw new Error('Invalid file path.');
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
			throw new Error(generic ? 'Links cannot cross workspace boundaries. Specify the target path directly.' : 'Links cannot cross vault boundaries. Specify the target path directly.');
		}
	};
	let requiresApproval = false;
	const checkPermission = (target: string) => {
		// 数据库、日志和向量索引都不是普通资料。请求路径和解析链接后的路径都检查。
		if (/(?:^|[\\/])\.scribe-ai[\\/]memory-v2(?:[\\/]|$)/iu.test(target)) {
			throw new Error('Memory storage is not a file tool resource.');
		}
		const allowed = operation === 'read' ? ctx.permissions.canRead(target) : ctx.permissions.canWrite(target);
		if (allowed) return;
		if ((options?.requestApproval || (options?.approvedRoot && isWithinPath(options.approvedRoot, target)))
			&& ctx.permissions.canRequestPath?.(target, operation)) {
			requiresApproval = true;
			return;
		}
		throw new Error('Path is outside the materials authorized for this task.');
	};
	if (!cachePath) checkPermission(requestedPath);
	let absolutePath: string;
	let fileStat: Stats | undefined;
	try {
		absolutePath = await realpath(requestedPath);
		if (cachePath) {
			if (relative(cachePath, absolutePath) !== '') throw new Error('Cached file moved.');
		} else {
			checkLinkScope(absolutePath);
			checkPermission(absolutePath);
		}
		fileStat = await stat(absolutePath);
		if (cachePath && (!fileStat.isFile() || fileStat.nlink !== 1)) throw new Error('Invalid cached file location.');
	} catch (error) {
		if (!hasFileErrorCode(error, 'ENOENT')) throw error;
		if (!options?.allowMissing) throw new Error('File or directory does not exist.');
		const existing = await lstat(requestedPath).catch((failure: unknown) => {
			if (!hasFileErrorCode(failure, 'ENOENT')) throw failure;
			return undefined;
		});
		if (existing) throw new Error('Target exists or points to a missing location.');
		const parent = await realpath(dirname(requestedPath)).catch((failure: unknown) => {
			if (hasFileErrorCode(failure, 'ENOENT')) throw new Error('Parent directory does not exist. Writes do not create folders. If the user did not specify this subdirectory, use a filename prefix in an authorized existing folder.');
			throw failure;
		});
		absolutePath = resolve(parent, basename(requestedPath));
		checkLinkScope(absolutePath);
		checkPermission(absolutePath);
	}
	if (operation === 'write' && fileStat?.isFile() && fileStat.nlink > 1) {
		throw new Error('Multiple hard links prevent editing this location independently.');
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
		throw new Error('File or folder location or state changed. Confirm again.');
	}
	return current;
}

/** 写入回调可能在宿主队列中等待。这里只复用原来已审批的同一目标，不再申请权限。 */
export function checkFileCommit(ctx: Pick<ToolContext, 'signal' | 'permissions' | 'checkAccess'>, path: ResolvedToolPath) {
	ctx.signal.throwIfAborted();
	ctx.checkAccess?.();
	const { permissions } = ctx;
	for (const target of new Set([path.requestedPath, path.absolutePath])) {
		if (!permissions.canWrite(target) && !(path.requiresApproval && permissions.canRequestPath?.(target, 'write'))) {
			throw new Error('File write permission changed.');
		}
	}
}

export async function openToolFile(path: ResolvedToolPath) {
	const file = await open(path.absolutePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const current = await file.stat();
		if (!current.isFile() || current.ino !== path.stat?.ino || current.dev !== path.stat?.dev
			|| (path.cacheOutput && current.nlink !== 1)) {
			throw new Error('File location or state changed. Confirm again.');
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
		throw new Error('File or line access changed during reading. Reread under current permissions.');
	}
}

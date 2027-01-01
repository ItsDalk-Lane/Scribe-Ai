import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative as pathRelative, resolve, sep } from 'node:path';
import { SCRIBE_DATA_DIRECTORY } from '../storage/paths';
import { memoryIndexExclusion } from '../settings/memoryPaths';
import {
	applyCategories,
	isHiddenName,
	isPathWithinDirectory,
	isTempFileName,
	normalizeDirectoryPath,
	normalizeVaultRelativePath,
	resolveDocumentKind,
} from './formats';
import { DEFAULT_MAX_FILE_BYTES } from './limits';
import {
	knowledgeError,
	type KnowledgeDiagnostic,
	type KnowledgeError,
	type KnowledgeScope,
	type KnowledgeScopeOptions,
	type ScannedFile,
	type ScopePathCheckOptions,
	type ScopePathDenyReason,
	type ScopePathEvaluation,
	type ScopeScanResult,
	type SkippedEntry,
} from './types';

const SKIPPED_CAP = 5000;

function isMissing(error: unknown): boolean {
	return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/** 所选根目录自身打不开或枚举失败时属于整体失败，不能退化成空扫描。 */
function rootWalkFailure(relative: string, error: unknown, stage: 'open' | 'enumerate'): KnowledgeDiagnostic {
	const label = relative || '.';
	const path = relative || undefined;
	if (isMissing(error)) {
		return { code: 'scope-missing', message: '所选目录已不存在：' + label, ...(path ? { path } : {}) };
	}
	const detail = error instanceof Error && error.message ? '（' + error.message + '）' : '';
	const osError = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
	return {
		code: 'scope-unreadable',
		message: (stage === 'open' ? '无法打开所选目录：' : '无法枚举所选目录：') + label + detail,
		...(path ? { path } : {}),
		...(osError ? { details: { osError } } : {}),
	};
}

export async function requireCanonicalVaultRoot(vaultRoot: string): Promise<string> {
	if (typeof vaultRoot !== 'string' || !vaultRoot || vaultRoot.includes('\0') || !isAbsolute(vaultRoot) || resolve(vaultRoot) !== vaultRoot) {
		throw knowledgeError('scope-invalid', '知识库根目录必须是无符号链接的规范绝对路径。');
	}
	let info;
	try {
		info = await lstat(vaultRoot);
	} catch (error) {
		if (isMissing(error)) throw knowledgeError('scope-missing', '知识库根目录不存在：' + vaultRoot, { path: vaultRoot });
		throw knowledgeError('scope-unreadable', '无法读取知识库根目录：' + vaultRoot, { path: vaultRoot });
	}
	if (!info.isDirectory() || info.isSymbolicLink()) {
		throw knowledgeError('scope-invalid', '知识库根目录不是普通目录：' + vaultRoot, { path: vaultRoot });
	}
	let canonical: string;
	try {
		canonical = await realpath(vaultRoot);
	} catch (error) {
		throw isMissing(error)
			? knowledgeError('scope-missing', '知识库根目录不存在：' + vaultRoot, { path: vaultRoot })
			: knowledgeError('scope-unreadable', '无法读取知识库根目录：' + vaultRoot, { path: vaultRoot });
	}
	if (canonical !== vaultRoot) throw knowledgeError('scope-invalid', '知识库根目录包含符号链接。', { path: vaultRoot });
	return vaultRoot;
}

function fail(diagnostics: KnowledgeDiagnostic[]): ScopeScanResult {
	return { ok: false, diagnostics };
}

function normalizeExclusions(options: KnowledgeScopeOptions): { directories: string[]; files: string[]; configDir: string; pluginDataDir: string } | KnowledgeDiagnostic {
	const directories: string[] = [];
	for (const raw of options.excludeDirectories ?? []) {
		const value = normalizeDirectoryPath(raw);
		if (value === undefined) {
			return { code: 'scope-invalid', message: '排除目录必须是库内相对路径：' + String(raw), details: { value: raw, field: 'excludeDirectories' } };
		}
		if (!directories.includes(value)) directories.push(value);
	}
	// 记忆目录（当前及历史）与私有元数据由边界统一注入排除，不能被知识库重复读取或外发。
	for (const raw of memoryIndexExclusion({ memoryRoots: options.memoryRoots }).excludeDirectories) {
		const value = normalizeDirectoryPath(raw);
		if (value !== undefined && !directories.includes(value)) directories.push(value);
	}
	const files: string[] = [];
	for (const raw of options.excludeFiles ?? []) {
		const value = normalizeVaultRelativePath(raw);
		if (value === undefined) {
			return { code: 'scope-invalid', message: '排除文件必须是库内相对路径：' + String(raw), details: { value: raw, field: 'excludeFiles' } };
		}
		if (!files.includes(value)) files.push(value);
	}
	// 默认兜底目录名；宿主应传入 Vault#configDir。
	const defaultConfigDir = ['.', 'obsidian'].join('');
	const configDir = normalizeDirectoryPath(options.configDir ?? defaultConfigDir);
	if (configDir === undefined) {
		return { code: 'scope-invalid', message: '配置目录设置无效。', details: { field: 'configDir' } };
	}
	const pluginDataDir = normalizeDirectoryPath(options.pluginDataDir ?? SCRIBE_DATA_DIRECTORY);
	if (pluginDataDir === undefined) {
		return { code: 'scope-invalid', message: '插件数据目录设置无效。', details: { field: 'pluginDataDir' } };
	}
	return { directories, files, configDir, pluginDataDir };
}

interface ResolvedScopeRules {
	directoryExclusions: string[];
	fileExclusions: string[];
	configDir: string;
	pluginDataDir: string;
	categories: ReturnType<typeof applyCategories>;
}

function resolveScopeRules(options: KnowledgeScopeOptions = {}): ResolvedScopeRules | KnowledgeDiagnostic {
	if (!options || typeof options !== 'object') return { code: 'scope-invalid', message: '范围配置无效。' };
	const normalized = normalizeExclusions(options);
	if ('code' in normalized) return normalized;
	return {
		directoryExclusions: normalized.directories,
		fileExclusions: normalized.files,
		configDir: normalized.configDir,
		pluginDataDir: normalized.pluginDataDir,
		categories: applyCategories(options.categories),
	};
}

type ScopePathBlockReason = 'hidden' | 'temp' | 'config' | 'plugin-data' | 'excluded';

const SCOPE_BLOCK_LABELS: Record<ScopePathBlockReason, string> = {
	hidden: '隐藏路径',
	temp: '临时路径',
	config: '配置目录',
	'plugin-data': '插件数据目录',
	excluded: '排除路径',
};

function scopeBlockedDiagnostic(reason: ScopePathBlockReason, path: string): KnowledgeDiagnostic {
	return {
		code: 'scope-protected',
		message: `所选路径位于受保护或排除的位置（${SCOPE_BLOCK_LABELS[reason]}）：${path}`,
		path,
		details: { reason },
	};
}

/** 同步判断路径自身及全部祖先段是否受保护/排除；跳过原因与扫描保持一致。 */
function scopePathBlockReason(relativePath: string, rules: ResolvedScopeRules, isDirectory: boolean): ScopePathBlockReason | undefined {
	if (isPathWithinDirectory(relativePath, rules.configDir)) return 'config';
	if (isPathWithinDirectory(relativePath, rules.pluginDataDir)) return 'plugin-data';
	const segments = relativePath ? relativePath.split('/') : [];
	if (segments.some(isHiddenName)) return 'hidden';
	if (rules.directoryExclusions.some((excluded) => isPathWithinDirectory(relativePath, excluded))) return 'excluded';
	if (!isDirectory && rules.fileExclusions.includes(relativePath)) return 'excluded';
	if (segments.some(isTempFileName)) return 'temp';
	return undefined;
}

function resolveRelativeScopePath(input: string, vaultRoot: string | undefined): { path: string } | { diagnostic: KnowledgeDiagnostic } {
	if (typeof input !== 'string' || !input || input.includes('\0')) {
		return { diagnostic: { code: 'scope-invalid', message: '所选路径必须是知识库内的相对路径或库内绝对路径。' } };
	}
	let candidate = input;
	if (isAbsolute(input)) {
		if (typeof vaultRoot !== 'string' || !vaultRoot || !isAbsolute(vaultRoot)) {
			return { diagnostic: { code: 'path-outside-vault', message: '绝对路径缺少可用的知识库根目录，无法判断归属。', path: input } };
		}
		const rel = pathRelative(resolve(vaultRoot), resolve(input));
		if (rel === '') return { path: '' };
		if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
			return { diagnostic: { code: 'path-outside-vault', message: '路径不在知识库范围内：' + input, path: input } };
		}
		candidate = sep === '/' ? rel : rel.split(sep).join('/');
	}
	const normalized = normalizeVaultRelativePath(candidate);
	if (normalized === undefined) {
		return { diagnostic: { code: 'scope-invalid', message: '所选路径必须是知识库内的相对路径：' + input, path: input } };
	}
	return { path: normalized };
}

/**
 * 统一同步路径判定接口：按范围配置判断相对路径或库内绝对路径是否允许进入/读取，并给出跳过原因。
 * 供扫描与后续服务层共用，避免各处重复实现隐藏、临时、配置、插件数据与排除规则。
 */
export function evaluateScopePath(input: string, options: ScopePathCheckOptions = {}): ScopePathEvaluation {
	const settings: ScopePathCheckOptions = options && typeof options === 'object' ? options : {};
	const rules = resolveScopeRules(settings);
	if ('code' in rules) {
		return { allowed: false, path: '', reason: 'invalid-path', diagnostic: rules };
	}
	const resolved = resolveRelativeScopePath(input, settings.vaultRoot);
	if ('diagnostic' in resolved) {
		const reason: ScopePathDenyReason = resolved.diagnostic.code === 'path-outside-vault' ? 'path-outside-vault' : 'invalid-path';
		return { allowed: false, path: '', reason, diagnostic: resolved.diagnostic };
	}
	const isDirectory = settings.isDirectory === true;
	const blocked = scopePathBlockReason(resolved.path, rules, isDirectory);
	if (blocked) {
		return { allowed: false, path: resolved.path, reason: blocked, diagnostic: scopeBlockedDiagnostic(blocked, resolved.path) };
	}
	if (!isDirectory) {
		const kind = resolveDocumentKind(resolved.path, rules.categories);
		if ('reason' in kind) return { allowed: false, path: resolved.path, reason: kind.reason };
		return { allowed: true, path: resolved.path, kind: kind.kind };
	}
	return { allowed: true, path: resolved.path };
}

interface WalkContext {
	vaultRoot: string;
	rules: ResolvedScopeRules;
	files: ScannedFile[];
	skipped: SkippedEntry[];
	diagnostics: KnowledgeDiagnostic[];
}

function skip(context: WalkContext, path: string, reason: SkippedEntry['reason']): void {
	if (context.skipped.length < SKIPPED_CAP) context.skipped.push({ path, reason });
}

async function walkDirectory(context: WalkContext, directoryRelative: string, directoryAbsolute: string, isRoot = false): Promise<KnowledgeDiagnostic | undefined> {
	let entries;
	let opened = false;
	try {
		const dir = await opendir(directoryAbsolute);
		opened = true;
		entries = [];
		for await (const entry of dir) entries.push({ name: entry.name, isDirectory: entry.isDirectory(), isFile: entry.isFile(), isSymbolicLink: entry.isSymbolicLink() });
	} catch (error) {
		// 只有所选根目录自身失败才是整体失败；普通子目录保持非致命诊断。
		if (isRoot) return rootWalkFailure(directoryRelative, error, opened ? 'enumerate' : 'open');
		if (isMissing(error)) {
			context.diagnostics.push({ code: 'scope-missing', message: '目录已不存在：' + directoryRelative, path: directoryRelative });
		} else {
			context.diagnostics.push({ code: 'scope-unreadable', message: '无法读取目录：' + directoryRelative, path: directoryRelative });
		}
		return undefined;
	}
	entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const entry of entries) {
		const relative = directoryRelative ? directoryRelative + '/' + entry.name : entry.name;
		const absolute = join(directoryAbsolute, entry.name);
		const nameReason = scopePathBlockReason(relative, context.rules, entry.isDirectory && !entry.isSymbolicLink);
		if (nameReason) {
			skip(context, relative, nameReason);
			continue;
		}
		let stat;
		try {
			stat = await lstat(absolute);
		} catch (error) {
			if (isMissing(error)) continue;
			context.diagnostics.push({
				code: 'file-unreadable',
				message: '无法读取文件信息：' + relative + '（' + (error instanceof Error ? error.message : String(error)) + '）',
				path: relative,
			});
			continue;
		}
		if (stat.isSymbolicLink()) {
			skip(context, relative, 'symlink');
			continue;
		}
		if (stat.isDirectory()) {
			let canonical: string;
			try {
				canonical = await realpath(absolute);
			} catch (error) {
				if (isMissing(error)) {
					context.diagnostics.push({ code: 'scope-missing', message: '目录在扫描期间消失：' + relative, path: relative });
				} else {
					context.diagnostics.push({ code: 'scope-unreadable', message: '无法解析目录：' + relative, path: relative });
				}
				continue;
			}
			if (canonical !== absolute) {
				const outside = canonical !== context.vaultRoot && !canonical.startsWith(context.vaultRoot + sep);
				context.diagnostics.push({
					code: outside ? 'path-outside-vault' : 'symlink-not-allowed',
					message: outside ? '目录解析到库外，已跳过：' + relative : '目录包含符号链接，已跳过：' + relative,
					path: relative,
				});
				skip(context, relative, 'symlink');
				continue;
			}
			await walkDirectory(context, relative, absolute);
			continue;
		}
		if (!stat.isFile()) {
			skip(context, relative, 'special');
			continue;
		}
		if (stat.nlink !== 1) {
			skip(context, relative, 'link');
			continue;
		}
		const kind = resolveDocumentKind(relative, context.rules.categories);
		if ('reason' in kind) {
			skip(context, relative, kind.reason);
			continue;
		}
		if (context.files.length >= 200_000) {
			context.diagnostics.push({ code: 'too-many-items', message: '文件数量超过扫描上限。', path: relative, details: { limit: 200_000 } });
			return;
		}
		context.files.push({ path: relative, absolutePath: absolute, kind: kind.kind, size: stat.size, mtimeMs: stat.mtimeMs,
			ctimeMs: stat.ctimeMs, dev: Number(stat.dev), ino: Number(stat.ino) });
	}
	return undefined;
}

async function statDirectory(vaultRoot: string, relative: string): Promise<{ absolute: string; identity: { dev: number; ino: number } } | KnowledgeDiagnostic> {
	const absolute = relative ? join(vaultRoot, relative) : vaultRoot;
	// 逐段确认路径上没有符号链接，避免中间段越界。
	if (relative) {
		let current = vaultRoot;
		for (const part of relative.split('/')) {
			current = join(current, part);
			let info;
			try {
				info = await lstat(current);
			} catch (error) {
				if (isMissing(error)) {
					return { code: 'scope-missing', message: '所选目录不存在或已被移除：' + relative, path: relative };
				}
				return { code: 'scope-unreadable', message: '无法读取所选目录：' + relative, path: relative };
			}
			if (info.isSymbolicLink()) {
				return { code: 'symlink-not-allowed', message: '所选目录或其上级目录是符号链接：' + relative, path: relative };
			}
		}
	}
	let info;
	try {
		info = await lstat(absolute);
	} catch (error) {
		if (isMissing(error)) return { code: 'scope-missing', message: '所选目录不存在或已被移除：' + relative, path: relative };
		return { code: 'scope-unreadable', message: '无法读取所选目录：' + relative, path: relative };
	}
	if (!info.isDirectory()) return { code: 'scope-invalid', message: '所选范围不是目录：' + relative, path: relative };
	let canonical: string;
	try {
		canonical = await realpath(absolute);
	} catch (error) {
		if (isMissing(error)) return { code: 'scope-missing', message: '所选目录不存在或已被移除：' + relative, path: relative };
		return { code: 'scope-unreadable', message: '无法解析所选目录：' + relative, path: relative };
	}
	if (canonical !== absolute) {
		const outside = canonical !== vaultRoot && !canonical.startsWith(vaultRoot + sep);
		return {
			code: outside ? 'path-outside-vault' : 'symlink-not-allowed',
			message: outside ? '所选目录解析到知识库之外。' : '所选目录包含符号链接。',
			path: relative,
		};
	}
	return { absolute, identity: { dev: Number(info.dev), ino: Number(info.ino) } };
}

export async function scanKnowledgeScope(vaultRoot: string, scope: KnowledgeScope, options: KnowledgeScopeOptions = {}): Promise<ScopeScanResult> {
	let root: string;
	try {
		root = await requireCanonicalVaultRoot(vaultRoot);
	} catch (error) {
		return fail([(error as KnowledgeError).diagnostic]);
	}
	const exclusions = resolveScopeRules(options);
	if ('code' in exclusions) return fail([exclusions]);
	if (!scope || (scope.kind !== 'vault' && scope.kind !== 'directory')) {
		return fail([{ code: 'scope-invalid', message: '范围必须是整库或指定目录。' }]);
	}
	let relative = '';
	if (scope.kind === 'directory') {
		const normalized = normalizeDirectoryPath(scope.path);
		if (normalized === undefined) {
			return fail([{ code: 'scope-invalid', message: '所选目录必须是知识库内的相对路径。', details: { path: scope.path } }]);
		}
		relative = normalized;
		// 所选目录自身及其祖先段都不能落在隐藏、临时、配置、插件数据或排除路径中。
		const blocked = scopePathBlockReason(relative, exclusions, true);
		if (blocked) return fail([scopeBlockedDiagnostic(blocked, relative)]);
	}
	const rootCheck = await statDirectory(root, relative);
	if ('code' in rootCheck) return fail([rootCheck]);
	const context: WalkContext = {
		vaultRoot: root,
		rules: exclusions,
		files: [],
		skipped: [],
		diagnostics: [],
	};
	const rootFailure = await walkDirectory(context, relative, rootCheck.absolute, true);
	if (rootFailure) return fail([rootFailure]);
	// 扫描结束后确认所选目录仍在原地；消失时绝不退化为整库。
	let after;
	try {
		after = await lstat(rootCheck.absolute);
	} catch (error) {
		if (isMissing(error)) {
			return fail([{ code: 'scope-missing', message: '所选目录在扫描期间消失：' + (relative || '.'), path: relative || undefined }]);
		}
		return fail([{ code: 'scope-unreadable', message: '扫描结束后无法确认所选目录。', path: relative || undefined }]);
	}
	if (!after.isDirectory() || Number(after.dev) !== rootCheck.identity.dev || Number(after.ino) !== rootCheck.identity.ino) {
		return fail([{ code: 'scope-missing', message: '所选目录在扫描期间发生替换或消失。', path: relative || undefined }]);
	}
	context.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	context.skipped.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return {
		ok: true,
		scope: scope.kind === 'vault' ? { kind: 'vault' } : { kind: 'directory', path: relative },
		files: context.files,
		skipped: context.skipped,
		diagnostics: context.diagnostics,
	};
}

/** 按校验过的路径安全读取文件：拒绝链接、硬链接、越界与读取期间被替换的文件。 */
export async function readScopedFile(vaultRoot: string, file: Pick<ScannedFile, 'path'>, maxBytes = DEFAULT_MAX_FILE_BYTES): Promise<Buffer> {
	const root = await requireCanonicalVaultRoot(vaultRoot);
	const relative = normalizeVaultRelativePath(file.path);
	if (relative === undefined) throw knowledgeError('scope-invalid', '无效的库内文件路径：' + String(file.path), { path: String(file.path) });
	const absolute = join(root, relative);
	const before = await lstat(absolute).catch((error: unknown) => {
		if (isMissing(error)) throw knowledgeError('file-unreadable', '文件不存在：' + relative, { path: relative });
		throw knowledgeError('file-unreadable', '无法读取文件信息：' + relative, { path: relative });
	});
	if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1) {
		throw knowledgeError('symlink-not-allowed', '文件是链接或特殊文件，已拒绝读取：' + relative, { path: relative });
	}
	if (before.size > maxBytes) {
		throw knowledgeError('file-too-large', `文件超过大小上限（${maxBytes} 字节）：${relative}`, { path: relative, details: { limit: maxBytes, actual: before.size } });
	}
	let handle;
	try {
		handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	} catch (error) {
		throw isMissing(error)
			? knowledgeError('file-unreadable', '文件不存在：' + relative, { path: relative })
			: knowledgeError('file-unreadable', '无法打开文件：' + relative, { path: relative });
	}
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.nlink !== 1 || info.ino !== before.ino || info.dev !== before.dev || info.size !== before.size
			|| info.mtimeMs !== before.mtimeMs || info.ctimeMs !== before.ctimeMs) {
			throw knowledgeError('file-changed', '文件在读取前发生变化：' + relative, { path: relative });
		}
		if (await realpath(absolute) !== absolute) {
			throw knowledgeError('symlink-not-allowed', '文件路径包含符号链接：' + relative, { path: relative });
		}
		const buffer = Buffer.alloc(Number(info.size));
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		if (offset !== buffer.length) throw knowledgeError('file-changed', '文件读取不完整：' + relative, { path: relative });
		const after = await lstat(absolute);
		if (after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size
			|| after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
			throw knowledgeError('file-changed', '文件在读取期间发生变化：' + relative, { path: relative });
		}
		return buffer;
	} finally {
		await handle.close();
	}
}

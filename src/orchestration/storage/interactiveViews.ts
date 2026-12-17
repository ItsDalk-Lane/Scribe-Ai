import { Buffer } from 'node:buffer';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { loadAssetPaths } from './conversationAssets';
import { ensurePrivateStoredDirectory } from './jsonFile';
import { conversationDirectory, conversationIdPattern, SCRIBE_DATA_DIRECTORY, scribeConversationPaths } from './paths';

export const VIEW_DIRECTORY_NAME = 'views';
export const VIEW_HTML_MAX_BYTES = 5_000_000;
export const VIEW_FILENAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*\.html$/u;

const documentTagPattern = /<(?:!doctype\b|\/?(?:html|head|body)(?:\s|>))/iu;

export type ViewReadErrorCode = 'missing' | 'outside' | 'invalid-fragment' | 'too-large' | 'unreadable';

export class ViewFileError extends Error {
	readonly code: ViewReadErrorCode;
	constructor(code: ViewReadErrorCode, message: string) {
		super(message);
		this.name = 'ViewFileError';
		this.code = code;
	}
}

export function viewDirectoryRelative(conversationId: string): string {
	if (!conversationIdPattern.test(conversationId)) throw new ViewFileError('outside', '对话编号无效。');
	return `${SCRIBE_DATA_DIRECTORY}/conversations/${conversationId}/${VIEW_DIRECTORY_NAME}`;
}

export function viewDirectoryPath(vaultRoot: string, conversationId: string): string {
	const root = scribeConversationPaths(resolve(vaultRoot)).conversations;
	return join(conversationDirectory(root, conversationId), VIEW_DIRECTORY_NAME);
}

/** 仅确保当前对话的私有视图目录存在，并逐级校验不是符号链接且权限私密。 */
export async function ensureConversationViewDirectory(vaultRoot: string, conversationId: string): Promise<string> {
	if (!conversationIdPattern.test(conversationId)) throw new ViewFileError('outside', '对话编号无效。');
	const canonicalVault = await realpath(resolve(vaultRoot));
	const paths = scribeConversationPaths(canonicalVault);
	const conversation = conversationDirectory(paths.conversations, conversationId);
	const directory = join(conversation, VIEW_DIRECTORY_NAME);
	for (const candidate of [paths.root, paths.conversations, conversation, directory]) {
		await ensurePrivateStoredDirectory(candidate);
	}
	return viewDirectoryRelative(conversationId);
}

export function assertViewFragment(html: string): void {
	if (Buffer.byteLength(html, 'utf8') > VIEW_HTML_MAX_BYTES) {
		throw new ViewFileError('too-large', '交互视图文件超过 5 MB 上限。');
	}
	if (html.includes('\0') || documentTagPattern.test(html)) {
		throw new ViewFileError('invalid-fragment', '交互视图必须是 HTML 片段，不能包含完整文档标签。');
	}
}

function normalizeReferenceToRelative(vaultRoot: string, canonicalVault: string, rawPath: string): string | undefined {
	const trimmed = rawPath.trim();
	if (!trimmed || trimmed.includes('\0') || /[\r\n]/u.test(trimmed)) return;
	const slashNormalized = trimmed.replaceAll('\\', '/');
	if (isAbsolute(trimmed) || win32.isAbsolute(trimmed)) {
		const absolute = resolve(trimmed);
		for (const root of [canonicalVault, resolve(vaultRoot)]) {
			const rel = relative(root, absolute);
			if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
				return rel.split(sep).join('/');
			}
		}
		return;
	}
	const normalized = posix.normalize(slashNormalized).replace(/^\.\//u, '');
	if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) return;
	return normalized;
}

function isMissingFileError(error: unknown): boolean {
	return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

export interface ReadViewFileResult {
	path: string;
	relativePath: string;
	html: string;
}

/**
 * 仅从当前对话自己的私有视图目录读取 HTML 片段（支持分叉后经资产映射继承的视图文件）。
 * 逐级拒绝符号链接，并用 O_NOFOLLOW + inode 核对防止切换替换。
 */
export async function readConversationViewFile(
	vaultRoot: string,
	conversationId: string,
	referencePath: string,
): Promise<ReadViewFileResult> {
	if (!conversationIdPattern.test(conversationId)) throw new ViewFileError('outside', '对话编号无效。');
	const canonicalVault = await realpath(resolve(vaultRoot));
	const paths = scribeConversationPaths(canonicalVault);
	const conversation = conversationDirectory(paths.conversations, conversationId);
	const expectedPrefix = `${viewDirectoryRelative(conversationId)}/`;

	let relativePath = normalizeReferenceToRelative(vaultRoot, canonicalVault, referencePath);
	if (!relativePath) throw new ViewFileError('outside', '视图文件不在当前对话的视图目录内。');
	if (!relativePath.startsWith(expectedPrefix)) {
		const aliases = await loadAssetPaths(conversation).catch(() => new Map<string, string>());
		const mapped = aliases.get(relativePath);
		if (mapped) relativePath = mapped;
	}
	if (!relativePath.startsWith(expectedPrefix)) {
		throw new ViewFileError('outside', '视图文件不在当前对话的视图目录内。');
	}
	const filename = relativePath.slice(expectedPrefix.length);
	if (filename.includes('/') || !VIEW_FILENAME_PATTERN.test(filename)) {
		throw new ViewFileError('outside', '视图文件名无效。');
	}

	const viewsDir = join(conversation, VIEW_DIRECTORY_NAME);
	const uid = process.getuid?.();
	for (const directory of [paths.root, paths.conversations, conversation, viewsDir]) {
		let stat;
		try {
			stat = await lstat(directory);
		} catch (error) {
			if (isMissingFileError(error)) throw new ViewFileError('missing', '找不到对应的视图文件。');
			throw new ViewFileError('unreadable', '无法读取视图目录。');
		}
		if (stat.isSymbolicLink() || !stat.isDirectory() || await realpath(directory) !== directory
			|| (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o022) !== 0))) {
			throw new ViewFileError('outside', '视图目录位置已变化。');
		}
	}

	const filePath = join(viewsDir, filename);
	let before;
	try {
		before = await lstat(filePath);
	} catch (error) {
		if (isMissingFileError(error)) throw new ViewFileError('missing', '找不到对应的视图文件。');
		throw new ViewFileError('unreadable', '无法读取视图文件。');
	}
	if (before.isSymbolicLink()) throw new ViewFileError('outside', '视图文件不能是符号链接。');
	if (!before.isFile() || before.nlink !== 1) throw new ViewFileError('outside', '视图文件必须是普通文件。');
	if (before.size > VIEW_HTML_MAX_BYTES) throw new ViewFileError('too-large', '交互视图文件超过 5 MB 上限。');
	if (await realpath(filePath) !== filePath) throw new ViewFileError('outside', '视图文件位置已变化。');

	let handle;
	try {
		handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	} catch (error) {
		if (isMissingFileError(error)) throw new ViewFileError('missing', '找不到对应的视图文件。');
		throw new ViewFileError('unreadable', '无法打开视图文件。');
	}
	try {
		const opened = await handle.stat();
		if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino) {
			throw new ViewFileError('outside', '视图文件在读取期间发生变化。');
		}
		const buffer = Buffer.alloc(VIEW_HTML_MAX_BYTES + 1);
		let used = 0;
		while (used < buffer.length) {
			const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used);
			if (!bytesRead) break;
			used += bytesRead;
		}
		if (used > VIEW_HTML_MAX_BYTES) throw new ViewFileError('too-large', '交互视图文件超过 5 MB 上限。');
		let html: string;
		try {
			html = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, used));
		} catch {
			throw new ViewFileError('invalid-fragment', '视图文件不是有效的 UTF-8 文本。');
		}
		assertViewFragment(html);
		return { path: filePath, relativePath, html };
	} finally {
		await handle.close();
	}
}

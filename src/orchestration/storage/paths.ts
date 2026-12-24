import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { GeneratedMediaRef } from '../../types';

export const SCRIBE_DATA_DIRECTORY = '.scribe-ai';
export const SKILL_LIBRARY = `${SCRIBE_DATA_DIRECTORY}/skills`;
export const IMAGE_CACHE_PREFIX = 'scribe-ai-image-';
export const VIDEO_CACHE_PREFIX = 'scribe-ai-video-';
export const GENERATED_MEDIA_CACHE_PREFIX = 'scribe-ai-generated-';

export function conversationPlanPrefix(conversationId: string): string {
	return `${conversationId}.plan.`;
}

export function runProgressFilename(conversationId: string, taskId: string): string {
	return `${conversationId}.${taskId}.progress.json`;
}

export function conversationPlanFilename(conversationId: string, taskId: string): string {
	return `${conversationPlanPrefix(conversationId)}${taskId}.md`;
}

export function scribeDataRoot(vaultRoot: string) {
	return join(vaultRoot, SCRIBE_DATA_DIRECTORY);
}

export function scribeConversationPaths(vaultRoot: string) {
	const root = scribeDataRoot(vaultRoot);
	return { root, conversations: join(root, 'conversations') };
}

export function scribeDataPaths(vaultRoot: string) {
	const { root, conversations } = scribeConversationPaths(vaultRoot);
	return {
		root,
		settings: join(root, 'settings.json'),
		state: join(root, 'state.json'),
		conversations,
		logs: join(root, 'logs'),
		memory: join(root, 'memory'), // Historical user files remain private after retirement.
		retrieval: join(root, 'retrieval'),
		// 独立维护的模型用量账本，按月追加；不随对话删除。
		usage: join(root, 'usage'),
		// 笔记的评论与备注，集中保存，不改动笔记正文。
		annotations: join(root, 'annotations.json'),
		cache: join(root, 'cache'),
		backups: join(root, 'backups'),
		skills: join(vaultRoot, SKILL_LIBRARY),
		migration: join(root, '.migration'),
	};
}

export const conversationIdPattern = /^(?!(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$)[A-Z0-9][A-Z0-9-]{0,95}$/i;
const primaryScope = 'root';

export function conversationDirectory(root: string, id: string): string {
	if (!conversationIdPattern.test(id)) throw new Error('对话编号无效。');
	return join(root, id);
}

// 旧编号可以是 diagnostics。在大小写不敏感的卷上也要把诊断文件与正文分开。
export function conversationDiagnosticName(id: string) {
	return id.toLowerCase() === 'diagnostics' ? '.diagnostics.jsonl' : 'diagnostics.jsonl';
}

export function conversationCacheDirectory(root: string, id: string): string {
	return basename(root) === 'conversations' ? join(conversationDirectory(root, id), 'cache') : conversationDirectory(root, id);
}

function cacheParts(path: string): string[] {
	const parts = path.split('/');
	return parts[1] === 'conversations' && parts[3] === 'cache'
		? [parts[0]!, 'cache', parts[2]!, ...parts.slice(4)] : parts;
}

export function fileBackupParts(path: string) {
	const parts = path.split('/');
	const nested = parts[1] === 'conversations' && parts[3] === 'backups';
	const [root, backups, task, file, ...extra] = nested ? [parts[0], ...parts.slice(3)] : parts;
	if (root !== SCRIBE_DATA_DIRECTORY || backups !== 'backups' || extra.length
		|| !task || !conversationIdPattern.test(task) || !file || !/^[a-f0-9]{64}\.bak$/u.test(file)) return;
	const conversation = nested ? parts[2] : undefined;
	if (nested && (!conversation || !conversationIdPattern.test(conversation))) return;
	return { task, file, conversation };
}

export function isFileBackupPath(path: string): boolean {
	const normalized = path.replaceAll('\\', '/');
	const marker = '/' + SCRIBE_DATA_DIRECTORY + '/';
	return fileBackupParts(path) !== undefined || (isAbsolute(path) && !normalized.split('/').includes('..')
		&& normalized.includes(marker) && fileBackupParts(normalized.slice(normalized.lastIndexOf(marker) + 1)) !== undefined);
}

export function localBackupPath(vault: string, path: string): string | undefined {
	const local = isAbsolute(path) ? relative(vault, path).split(sep).join('/') : path;
	return fileBackupParts(local) ? local : undefined;
}

export function scribeCacheScope(cacheRoot: string, conversationId: string | undefined, subagentId?: string): string | undefined {
	if (!conversationId || !conversationIdPattern.test(conversationId)) return;
	if (subagentId !== undefined && (!conversationIdPattern.test(subagentId) || subagentId.toLowerCase() === primaryScope)) return;
	return join(conversationCacheDirectory(cacheRoot, conversationId), subagentId ?? primaryScope);
}

export function isCachedImagePath(path: string, conversationId?: string, subagentId?: string): boolean {
	const [root, cache, conversation, owner, directory, file, ...extra] = cacheParts(path);
	return root === SCRIBE_DATA_DIRECTORY && cache === 'cache' && !extra.length
		&& !!conversation && conversationIdPattern.test(conversation) && !!owner && conversationIdPattern.test(owner)
		&& (conversationId === undefined || (conversation === conversationId && owner === (subagentId ?? primaryScope)))
		&& /^scribe-ai-image-[A-Za-z0-9]{6}$/u.test(directory ?? '')
		&& /^(?:image|screenshot)\.(?:png|jpg|gif|webp)$/u.test(file ?? '');
}

const generatedMediaExtensions = {
	image: /\.(?:avif|gif|jpe?g|png|webp)$/iu,
	video: /\.(?:m4v|mov|mp4|webm)$/iu,
	audio: /\.(?:aac|flac|m4a|mp3|oga|ogg|opus|pcm|wav)$/iu,
};

export function isGeneratedMediaCachePath(path: string, conversationId?: string, subagentId?: string): boolean {
	const [root, cache, conversation, owner, directory, file, ...extra] = cacheParts(path);
	return root === SCRIBE_DATA_DIRECTORY && cache === 'cache' && !extra.length
		&& !!conversation && conversationIdPattern.test(conversation) && !!owner && conversationIdPattern.test(owner)
		&& (conversationId === undefined || (conversation === conversationId && owner === (subagentId ?? primaryScope)))
		&& /^scribe-ai-generated-[A-Za-z0-9]{6}$/u.test(directory ?? '')
		&& !!file && /^[A-Za-z0-9_-]{1,96}\.[A-Za-z0-9]{2,5}$/u.test(file)
		&& Object.values(generatedMediaExtensions).some((pattern) => pattern.test(file));
}

export function isGeneratedMediaRef(value: unknown): value is GeneratedMediaRef {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const { kind, path, sampleRate, integrity } = value as Partial<GeneratedMediaRef>;
	if ('integrity' in value && (!integrity || typeof integrity !== 'object' || Array.isArray(integrity)
		|| !Number.isSafeInteger(integrity.bytes) || integrity.bytes < 1 || integrity.bytes > (kind === 'video' ? 200 : 32) * 1024 * 1024
		|| typeof integrity.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(integrity.sha256))) return false;
	if ((kind !== 'image' && kind !== 'video' && kind !== 'audio') || typeof path !== 'string' || path.length > 4_096
		|| /[:\\]/u.test(path) || Array.from(path).some((character) => character.charCodeAt(0) < 32)
		|| !generatedMediaExtensions[kind].test(path)) return false;
	if (/\.pcm$/iu.test(path)) {
		if (typeof sampleRate !== 'number' || !Number.isInteger(sampleRate) || sampleRate < 8_000 || sampleRate > 48_000) return false;
	} else if (sampleRate !== undefined) return false;
	const parts = path.split('/');
	if (parts.some((part) => !part || part === '.' || part === '..')) return false;
	const root = parts[0]!.toLowerCase();
	return root !== SCRIBE_DATA_DIRECTORY || isGeneratedMediaCachePath(path);
}

export function isGeneratedVideoJobId(value: unknown): value is string {
	return typeof value === 'string' && /^[a-f0-9]{32}$/u.test(value);
}

export function isScribeCacheOutput(cacheRoot: string, path: string, conversationId: string, subagentId?: string): boolean {
	const scope = scribeCacheScope(cacheRoot, conversationId, subagentId);
	if (!scope) return false;
	const child = relative(dirname(scope), path);
	if (isAbsolute(child)) return false;
	const [owner, outputDir, file, ...rest] = child.split(sep);
	if (rest.length || !owner || !conversationIdPattern.test(owner) || !outputDir || !file || (subagentId !== undefined && owner !== subagentId)) return false;
	return (/^scribe-ai-tools-[A-Za-z0-9]{6}$/u.test(outputDir) && file === 'result.txt')
		|| (/^scribe-ai-shell-[A-Za-z0-9]{6}$/u.test(outputDir) && (file === 'stdout.log' || file === 'stderr.log'));
}

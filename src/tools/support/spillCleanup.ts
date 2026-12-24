import { lstatSync, readdirSync, rmdirSync, unlinkSync, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { conversationCacheDirectory, conversationIdPattern, isCachedImagePath, isGeneratedMediaCachePath, isScribeCacheOutput, scribeCacheScope } from '../../orchestration/storage/paths';
import { sameVersion } from './pathUtils';
import { ownedPrivateDirectory, SHELL_SPILL_PREFIX, TOOL_SPILL_PREFIX } from './resultSpill';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ROOT_PREFIXES = [SHELL_SPILL_PREFIX, TOOL_SPILL_PREFIX];
/** DSH's local spill default: files older than this are reclaimed on the next start. */
export const CLEANUP_PERIOD_DAYS = 30;

export interface SpillSweepOptions {
	cacheDirectory?: string;
	/** 旧输出所在的系统临时目录，测试可覆盖。 */
	baseDir?: string;
	/** Age cutoff in days; `0` disables cleanup. */
	cleanupPeriodDays?: number;
	/** Clock override for tests. */
	now?: number;
	current?: () => boolean;
}

function removableFile(path: string) {
	try {
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) return undefined;
		return stat;
	} catch {
		return undefined;
	}
}

function listEntries(root: string) {
	try { return readdirSync(root, { withFileTypes: true }); }
	catch { return []; }
}

function pruneEmpty(path: string): void {
	// 保留非空目录，其他进程也可能正在写入。
	try { rmdirSync(path); } catch { /* 下次启动时再清理。 */ }
}

function sweepRoot(root: string, cutoffMs: number): void {
	for (const entry of listEntries(root)) {
		if (!entry.isFile()) continue;
		const path = join(root, entry.name);
		const stat = removableFile(path);
		if (!stat || stat.mtimeMs >= cutoffMs) continue;
		try { unlinkSync(path); } catch { /* Best effort; leave the entry for a later sweep. */ }
	}
	pruneEmpty(root);
}

function sweepSpillRoots(base: string, cutoffMs: number): void {
	for (const entry of listEntries(base)) {
		if (!entry.isDirectory() || !ROOT_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;
		const root = join(base, entry.name);
		if (ownedPrivateDirectory(root)) sweepRoot(root, cutoffMs);
	}
}

type RetainedImages = () => Promise<ReadonlySet<string> & { recheck?: () => void }>;

function checkedCacheDirectory(cache: string, path: string): boolean {
	if (!ownedPrivateDirectory(dirname(cache)) || !ownedPrivateDirectory(cache)) return false;
	let current = cache;
	for (const part of relative(cache, path).split(sep)) {
		current = join(current, part);
		if (!ownedPrivateDirectory(current)) return false;
	}
	return true;
}

function cacheChildren(root: string): string[] {
	return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
		.map((entry) => join(root, entry.name)).filter(ownedPrivateDirectory);
}

async function cleanCache(cache: string, cutoff: number, retained?: RetainedImages,
	deletion?: { id: string; shared: ReadonlySet<string> }, current = () => true): Promise<void> {
	if (!current()) throw new Error('缓存仍在使用。');
	if (!lstatSync(cache, { throwIfNoEntry: false })) return;
	if (!ownedPrivateDirectory(dirname(cache)) || !ownedPrivateDirectory(cache)) throw new Error('Cache directory moved.');
	const vault = dirname(dirname(cache));
	const candidates = new Map<string, { file: string; stat: Stats }>();
	// 工具返回后，文件引用还需要随消息或后台视频记录落盘。
	if (!deletion) cutoff = Math.min(cutoff, Date.now() - 60_000);
	const owners = deletion && new Set([deletion.id, ...Array.from(deletion.shared, (path) => path.split('/')[2]!)]);
	const chats = owners ? [...owners].filter((id) => scribeCacheScope(cache, id)).map((id) => join(cache, id)).filter(ownedPrivateDirectory)
		: cacheChildren(cache);
	for (const chat of chats) {
		const id = basename(chat);
		if (!scribeCacheScope(cache, id)) continue;
		const cacheForChat = conversationCacheDirectory(cache, id);
		if (!ownedPrivateDirectory(cacheForChat)) continue;
		for (const owner of cacheChildren(cacheForChat)) {
			if (!conversationIdPattern.test(basename(owner))) continue;
			for (const dir of cacheChildren(owner)) {
				const prefix = basename(dir);
				if (!/^scribe-ai-(?:tools|shell|image|video|generated)-[A-Za-z0-9]{6}$/u.test(prefix)) continue;
				for (const entry of readdirSync(dir, { withFileTypes: true })) {
					if (!entry.isFile()) continue;
					const file = join(dir, entry.name);
					const path = relative(vault, file).split(sep).join('/');
					if (deletion && id !== deletion.id && !deletion.shared.has(path)) continue;
					const tool = isScribeCacheOutput(cache, file, id);
					const video = /^scribe-ai-video-/u.test(prefix) && ['source', 'converted.mp4'].includes(entry.name);
					if (!tool && !video && !isCachedImagePath(path) && !isGeneratedMediaCachePath(path)
						&& !(deletion && prefix.startsWith('scribe-ai-generated-') && entry.name === 'partial')) continue;
					if (!retained && (!tool || basename(cache) === 'conversations')) continue;
					const stat = removableFile(file);
					if (stat && stat.mtimeMs < cutoff) candidates.set(path, { file, stat });
				}
			}
		}
	}
	if (candidates.size) {
		const keep = new Set<string>();
		const references = await retained?.();
		references?.recheck?.();
		for (const path of references ?? []) {
			const normalized = path.replaceAll('\\', '/').toLowerCase();
			keep.add(normalized);
			// 旧引用和迁移后的新路径指向同一份附件。
			keep.add(normalized.replace(/^\.scribe-ai\/cache\/([^/]+)\//u, '.scribe-ai/conversations/$1/cache/'));
		}
		if (!current()) throw new Error('清理期间缓存使用状态已变化。');
		for (const [path, { file, stat }] of candidates) {
			if (keep.has(path.toLowerCase()) || keep.has(file.split(sep).join('/').toLowerCase())) continue;
			if (!checkedCacheDirectory(cache, dirname(file))) throw new Error('Cache directory moved.');
			const now = removableFile(file);
			if (!now || !sameVersion(now, stat) || !current()) continue;
			unlinkSync(file);
			// 只收尾本次确实清空的临时目录，不动工具刚创建、尚未写入的其他空目录。
			const dir = dirname(file), owner = dirname(dir);
			for (const parent of [dir, owner, dirname(owner)]) {
				if (checkedCacheDirectory(cache, parent)) pruneEmpty(parent);
			}
		}
	}
}

export function clearSpillFiles(cache: string, retained: RetainedImages, current?: () => boolean): Promise<void> {
	return cleanCache(cache, Infinity, retained, undefined, current);
}

export function removeConversationSpills(cache: string, id: string, shared: ReadonlySet<string>, retained: RetainedImages): Promise<void> {
	return cleanCache(cache, Infinity, retained, { id, shared });
}

export async function sweepSpillFiles(options: SpillSweepOptions = {}, retained?: RetainedImages): Promise<void> {
	const days = options.cleanupPeriodDays ?? CLEANUP_PERIOD_DAYS;
	if (!Number.isFinite(days) || days <= 0 || (options.current && !options.current())) return;
	const cutoff = (options.now ?? Date.now()) - days * MS_PER_DAY;
	// 当前库无法核实其他库或旧进程对系统临时文件的引用。
	if (options.baseDir || !options.cacheDirectory) sweepSpillRoots(options.baseDir ?? tmpdir(), cutoff);
	if (options.cacheDirectory) await cleanCache(options.cacheDirectory, cutoff, retained, undefined, options.current);
}

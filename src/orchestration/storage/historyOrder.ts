import { firstBrotli, isArchive, validArchiveFlags } from './conversationArchive';
import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, unlinkSync, watch, type BigIntStats, type FSWatcher } from 'node:fs';
import { lstat, open, readdir, unlink } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import type { ConversationSummary, HistoryPage, HistoryQuery } from '../../types';
import { ensurePrivateStoredDirectory, openStoredFile, storageStat, writeStoredText } from './jsonFile';
import { conversationIdPattern } from './paths';
import { sameVersion } from '../../tools/support/pathUtils';
import { aliasFile } from './conversationAssets';
import { HistorySamples, writeGroup, writerGroups } from './historyVersions';

// 只记录排序所依赖的文件，不保存标题或正文。目录版本用于跳过目录枚举，
// 绝不能代替文件版本。分段数量和标志只用于构造已知文件名，不接受索引提供的路径。
export interface HistoryProof {
	directory?: string;
	parts: number;
	flags: number;
	version: string;
	/** 已知摘要来自日志。此时目标只属于操作版本，不影响列表分组和时间。 */
	primary?: true;
}
/** 仅随单次读取传递，取自本来已经打开的句柄。 */
export interface HistoryCapture {
	directory?: string;
	body?: string;
	workspace?: string;
	proof?: HistoryProof;
}
type Position = Pick<ConversationSummary, 'id' | 'updatedAt' | 'workspacePath' | 'archived'>;
export interface HistoryRank extends Position {
	proof?: HistoryProof;
	// bound 表示尚未判定分组或是否可显示，时间为所有可能来源中的上界。
	// hidden 保留目前没有摘要的目录，防止离线改写让它重新可见时漏掉。
	state?: 'bound' | 'hidden';
}
type OrderKey = Pick<HistoryRank, 'id' | 'updatedAt'>;
// 压缩不改变分组。只在原始修改时间也相符时，才允许沿用已保存的分组。
type RankUpdate = HistoryRank | (OrderKey & { before: number; original?: string; installed?: string });
export const byRecent = (a: OrderKey, b: OrderKey) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);

function rankOf({ id, updatedAt, workspacePath, archived }: Position): HistoryRank {
	return { id, updatedAt, workspacePath, archived };
}

const pageSize = 96;
const directoryDepth = 6;
const historyOrderFolder = '.history-order-v1';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const compareId = (a: HistoryRank, b: HistoryRank) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const sameRank = (a: HistoryRank, b: HistoryRank) => a.id === b.id && a.updatedAt === b.updatedAt
	&& a.workspacePath === b.workspacePath && !!a.archived === !!b.archived && a.state === b.state;
const sameProof = (a?: HistoryProof, b?: HistoryProof) => a === b || (!!a && !!b && a.directory === b.directory
	&& a.parts === b.parts && a.flags === b.flags && a.version === b.version && a.primary === b.primary);

interface Block {
	key: string;
	last: string;
	heads: HistoryRank[];
	rest: HistoryRank[];
	bounds?: true;
	/** 本页的写入分组，只用于定位需要核对的会话。 */
	writers?: number;
}
interface Directory {
	stamp: string;
	// 最近一次实际核对过目录成员的版本。指针写入和普通排序提交不得推进它。
	members?: string;
	memberHash?: string;
	locale: string;
	blocks: Block[];
}
interface Changes {
	created: Map<string, string>;
	replaced: Set<string>;
	blocks: Map<string, HistoryRank[]>;
}

class UnreadablePage extends Error {}
export class HistoryChanged extends Error {
	constructor(readonly id: string) { super('核对期间对话记录已变化。'); }
}

function validRank(value: HistoryRank) {
	return value && typeof value.id === 'string' && conversationIdPattern.test(value.id) && Number.isFinite(value.updatedAt)
		&& (value.state === undefined || ((value.state === 'bound' || (value.state === 'hidden' && value.updatedAt === 0))
			&& value.workspacePath === undefined && !value.proof?.primary))
		&& (value.proof === undefined || (value.proof && Number.isSafeInteger(value.proof.parts) && value.proof.parts >= 0
			&& Number.isInteger(value.proof.flags) && value.proof.flags >= 0 && value.proof.flags < 128
			&& validArchiveFlags(value.proof.flags, value.proof.parts)
			&& (value.proof.primary === undefined || value.proof.primary === true)
			&& typeof value.proof.version === 'string' && value.proof.version.length <= 2048
			&& (value.proof.directory === undefined || typeof value.proof.directory === 'string')))
		&& (value.workspacePath === undefined || (typeof value.workspacePath === 'string' && value.workspacePath.length <= 32768
			&& !value.workspacePath.includes('\0'))) && (value.archived === undefined || value.archived === true);
}

function describe(rows: HistoryRank[], key: string, grouped = true): Block {
	// 叶页按编号划界，按时间保存。目录含每个工作区、归档状态各自的前几项。
	// 剩余项的最大排序键决定查询是否还需要读取这一页。
	let last = '';
	const groups = new Map<string, number>();
	const heads: HistoryRank[] = [];
	const rest: HistoryRank[] = [];
	let bounds = false;
	let writers = 0;
	for (const row of rows) {
		if (grouped) writers |= 1 << writeGroup(row.id);
		if (row.id > last) last = row.id;
		if (row.state === 'hidden') continue;
		if (row.state === 'bound') bounds = true;
		const group = (row.archived ? '1' : '0') + (row.workspacePath ?? '');
		const count = groups.get(group) ?? 0;
		if (count <= directoryDepth) {
			// 文件指纹只在叶页中出现。时间上界和分组足以筛选候选行。
			const head = row.proof ? { ...rankOf(row), state: row.state } : row;
			(count < directoryDepth ? heads : rest).push(head);
		}
		groups.set(group, count + 1);
	}
	const block: Block = { key, last, heads, rest, ...(bounds && { bounds: true as const }) };
	if (grouped) block.writers = writers;
	return block;
}

function locate(blocks: Block[], id: string) {
	let lo = 0, hi = blocks.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (blocks[mid]!.last < id) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

async function readText(path: string, limit: number) {
	const { file, stat } = await openStoredFile(path, true);
	try {
		if (stat.size > limit) throw new Error('历史顺序索引过大。');
		return await file.readFile('utf8');
	} finally { await file.close(); }
}

let language: string | undefined;
const locale = () => language ??= new Intl.Collator().resolvedOptions().locale;
async function rootStamp(root: string) {
	try {
		const stat = await lstat(root, { bigint: true });
		return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join('/');
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
		throw error;
	}
}

// 索引文件使用内容散列命名，先写新页，最后原子替换目录。旧目录永远不会指向半页。
function createPages(folder: string) {
	const catalog = join(folder, 'order');
	const signatures = new WeakMap<Directory, string>();
	const pathFor = (key: string) => join(folder, key + '.page');
	const anchor = join(folder, 'root');
	// 指针、跟踪记录和子目录的创建只改变根目录身份。单独衔接这条变化链，
	// 未能从旧身份连续推导到新身份时，不能替未知的外部增删背书。
	async function bridge() {
		if (!await storageStat(anchor)) return;
		const raw = await readText(anchor, 1024);
		const [base, next, digest] = raw.split('\n');
		if (!base || !next || hash(base + '\n' + next) !== digest) throw new Error('历史目录版本无效。');
		return { base, next };
	}
	async function moved(before: string, after: string) {
		if (!before || !after || before === after) return;
		const previous = await bridge().catch(() => undefined);
		const base = previous?.next === before ? previous.base : before;
		const body = base + '\n' + after;
		await writeStoredText(anchor, body + '\n' + hash(body));
	}
	async function current(data: Directory, stamp: string) {
		if (data.stamp === stamp) return true;
		const link = await bridge();
		if (!link || link.base !== data.stamp || link.next !== stamp) return false;
		data.stamp = stamp;
		return true;
	}

	async function read() {
		const text = await readText(catalog, 16 * 1024 * 1024);
		const body = text.slice(65);
		const signature = text.slice(0, 64);
		if (text[64] !== '\n' || hash(body) !== signature) throw new Error('历史顺序目录已损坏。');
		const data = JSON.parse(body) as Directory;
		if (typeof data.stamp !== 'string' || !data.stamp || data.locale !== locale() || !Array.isArray(data.blocks)) throw new Error('历史顺序目录需要更新。');
		let last = '';
		for (const block of data.blocks) {
			if (typeof block.key !== 'string' || !/^[a-f0-9]{64}$/u.test(block.key)
				|| typeof block.last !== 'string' || !conversationIdPattern.test(block.last) || block.last <= last
				|| (block.bounds !== undefined && block.bounds !== true)
				|| (block.writers !== undefined && (!Number.isInteger(block.writers) || block.writers < 1 || block.writers >= (1 << writerGroups)))
				|| !Array.isArray(block.heads) || block.heads.length > pageSize
				|| !block.heads.every(row => validRank(row) && row.id > last && row.id <= block.last)
				|| !Array.isArray(block.rest) || block.rest.length > pageSize
				|| !block.rest.every(row => validRank(row) && row.id > last && row.id <= block.last)) {
				throw new Error('历史顺序分区无效。');
			}
			// 旧摘要和分组标记不参与判断，分页正文仍可独立校验。
			if ('groups' in block) delete block.groups;
			if ('individual' in block) delete block.individual;
			last = block.last;
		}
		// 旧游标或启动清理摘要都不能为本次查询证明成员完整。
		// 保留可核对的分页，首次查询重新确认实际成员，成功提交后才淘汰旧字段。
		if ('events' in data || 'inventory' in data || 'versions' in data) {
			if ('events' in data) delete data.events;
			if ('inventory' in data) delete data.inventory;
			delete data.members;
			delete data.memberHash;
			if ('versions' in data) delete data.versions;
		}
		signatures.set(data, signature);
		return data;
	}

	async function load(block: Block, changes: Changes) {
		const saved = changes.blocks.get(block.key);
		if (saved) return saved;
		try {
			const body = await readText(pathFor(block.key), 16 * 1024 * 1024);
			if (hash(body) !== block.key) throw new UnreadablePage();
			const rows = JSON.parse(body) as HistoryRank[];
			if (!Array.isArray(rows) || !rows.length || rows.length > pageSize || !rows.every(validRank)
				|| rows.some((row, i) => i > 0 && byRecent(rows[i - 1]!, row) >= 0)
				|| new Set(rows.map(row => row.id)).size !== rows.length
				|| JSON.stringify(describe(rows, block.key, block.writers !== undefined)) !== JSON.stringify(block)) throw new UnreadablePage();
			changes.blocks.set(block.key, rows);
			return rows;
		} catch { throw new UnreadablePage('历史顺序分页已变化或损坏。'); }
	}

	function split(rows: HistoryRank[], changes: Changes) {
		const parts: Block[] = [];
		rows.sort(compareId);
		if (!rows.length) return parts;
		const width = Math.ceil(rows.length / Math.ceil(rows.length / pageSize));
		for (let i = 0; i < rows.length; i += width) {
			const slice = rows.slice(i, i + width).sort(byRecent);
			const body = JSON.stringify(slice);
			const key = hash(body);
			changes.blocks.set(key, slice);
			changes.created.set(key, body);
			parts.push(describe(slice, key));
		}
		return parts;
	}

	// 一次查询可能要修正多个相邻编号。同一叶页只读、排序和计算散列一次。
	async function replace(data: Directory, changes: Changes, updates: ReadonlyMap<string, HistoryRank | undefined>) {
		const grouped = new Map<number, Map<string, HistoryRank | undefined>>();
		for (const [id, rank] of updates) {
			const at = Math.max(0, Math.min(locate(data.blocks, id), data.blocks.length - 1));
			const group = grouped.get(at) ?? new Map<string, HistoryRank | undefined>();
			group.set(id, rank);
			grouped.set(at, group);
		}
		for (const at of [...grouped.keys()].sort((a, b) => b - a)) {
			const group = grouped.get(at)!;
			const block = data.blocks[at];
			const rows = block ? await load(block, changes) : [];
			const updated: HistoryRank[] = [];
			let modified = false;
			for (const row of rows) {
				if (!group.has(row.id)) { updated.push(row); continue; }
				const next = group.get(row.id);
				group.delete(row.id);
				if (next) updated.push(next);
				else delete data.memberHash;
				if (!next || !sameProof(row.proof, next.proof) || !sameRank(row, next)) modified = true;
			}
			for (const row of group.values()) {
				if (!row) continue;
				delete data.memberHash;
				updated.push(row);
				modified = true;
			}
			if (!modified) continue;
			if (block) {
				changes.blocks.delete(block.key);
				if (!changes.created.delete(block.key)) changes.replaced.add(block.key);
			}
			data.blocks.splice(at, block ? 1 : 0, ...split(updated, changes));
		}
	}

	async function save(data: Directory, changes?: Changes, rebuild = false, signal?: AbortSignal) {
		if (changes) {
			for (const { key } of data.blocks) {
				signal?.throwIfAborted();
				const body = changes.created.get(key);
				if (body) await writeStoredText(pathFor(key), body);
			}
		}
		signal?.throwIfAborted();
		const body = JSON.stringify(data);
		const signature = hash(body);
		await writeStoredText(catalog, signature + '\n' + body);
		signatures.set(data, signature);
		await unlink(anchor).catch(() => {});
		if (!changes) return;
		if (rebuild || changes.replaced.size) {
			await reclaim(() => !signal?.aborted, rebuild ? undefined : changes.replaced).catch(() => {});
		}
	}

	// 与分页发布共用目录锁。读取已经提交的指针，不能凭上一次查询留在内存里的页号清理。
	async function reclaim(current: () => boolean, replaced?: Set<string>) {
		const before = await storageStat(catalog);
		if (!before?.isFile() || !current()) return;
		const data = await read();
		const used = new Set(data.blocks.map(block => block.key));
		const candidates = replaced ?? new Set((await readdir(folder))
			.filter(name => /^[a-f0-9]{64}\.page$/u.test(name)).map(name => name.slice(0, 64)).filter(key => !used.has(key)));
		// 独立清理先确认当前目录指向的每一页都可读。发布时只处理刚刚核实并替换的页。
		if (!replaced && candidates.size) for (const block of data.blocks) {
			if (!current()) return;
			await load(block, edits());
		}
		for (const key of candidates) {
			if (used.has(key)) continue;
			if (!current()) return;
			const path = pathFor(key);
			const stat = await storageStat(path);
			if (!stat?.isFile() || stat.nlink !== 1 || stat.mtimeMs > before.mtimeMs) continue;
			const stale = await readText(path, 16 * 1024 * 1024).catch(() => undefined);
			if (!stale || hash(stale) !== key) continue;
			try {
				const rows: unknown = JSON.parse(stale);
				if (!Array.isArray(rows) || !rows.length || rows.length > pageSize || !rows.every(validRank)) continue;
				if (!current() || !sameVersion(lstatSync(catalog), before)) return;
				if (sameVersion(lstatSync(path), stat)) unlinkSync(path);
			} catch { /* 无法确认归属或文件已变化时保留。 */ }
		}
	}

	return { catalog, read, load, replace, save, reclaim, moved, current, signature: (data: Directory) => signatures.get(data) };
}

type Pages = ReturnType<typeof createPages>;
function edits(): Changes {
	return { blocks: new Map(), replaced: new Set(), created: new Map() };
}

// 排序和分组投影共用同一套比较规则，包括关联笔记优先和时间相同的编号次序。
function ranking(query: HistoryQuery) {
	const { scopes } = query;
	const linked = query.linked?.length ? new Set(query.linked) : undefined;
	const compare = (a: HistoryRank, b: HistoryRank) =>
		Number(!!linked?.has(b.id)) - Number(!!linked?.has(a.id)) || byRecent(a, b);
	const requested = scopes.map(scope => {
		const paths = scope.paths && new Set(scope.paths);
		const matches = (row: HistoryRank) => !!row.archived === query.archived
			&& (!paths || (row.workspacePath ? paths.has(row.workspacePath) : scope.includeVault));
		return { scope, matches, best: [] as HistoryRank[] };
	});
	function offer(row: HistoryRank) {
		if (row.state === 'hidden') return;
		for (const { best, scope, matches } of requested) {
			if (!matches(row)) continue;
			if (best.length > scope.limit && compare(row, best[scope.limit]!) >= 0) continue;
			let lo = 0, hi = best.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (compare(row, best[mid]!) < 0) hi = mid;
				else lo = mid + 1;
			}
			best.splice(lo, 0, row);
			if (best.length > scope.limit + 1) best.pop();
		}
	}
	return { requested, linked, compare, offer };
}

async function select(data: Directory, pages: Pages, changes: Changes, query: HistoryQuery) {
	const { signal } = query;
	const verify = new Set<string>();
	const { requested, linked, compare, offer } = ranking(query);
	const folders = new Map<string, HistoryRank>();
	function folder(row: HistoryRank) {
		if (query.omitFolders || !row.workspacePath) return;
		const previous = folders.get(row.workspacePath);
		if (!previous || byRecent(row, previous) < 0) folders.set(row.workspacePath, row);
	}
	const linkedBlocks = new Set<number>();
	for (const id of linked ?? []) linkedBlocks.add(locate(data.blocks, id));
	const tail: { block: Block; bound: HistoryRank }[] = [];
	for (let i = 0; i < data.blocks.length; i++) {
		const block = data.blocks[i]!;
		for (const head of block.heads) folder(head);
		const bound = block.rest.find(row => requested.some(({ matches }) => matches(row)));
		if (bound && linkedBlocks.has(i)) {
			signal.throwIfAborted();
			for (const row of await pages.load(block, changes)) offer(row);
		} else {
			for (const row of block.heads) offer(row);
			if (bound) tail.push({ block, bound });
		}
	}
	// 未关联笔记的剩余记录只可能排在分区上界之后。已满足所有分组时停止读页。
	tail.sort((a, b) => byRecent(a.bound, b.bound));
	for (const { block, bound } of tail) {
		signal.throwIfAborted();
		if (requested.every(({ scope, best }) => best.length > scope.limit && compare(bound, best[scope.limit]!) >= 0)) break;
		if (!block.rest.some(row => requested.some(({ scope, best, matches }) =>
			matches(row) && (best.length <= scope.limit || compare(row, best[scope.limit]!) < 0)))) continue;
		const seen = new Set(block.heads.map(row => row.id));
		for (const row of await pages.load(block, changes)) if (!seen.has(row.id)) offer(row);
	}
	const local = new Map<string, ConversationSummary>();
	if (!query.archived) for (const row of query.local ?? []) {
		const block = data.blocks[locate(data.blocks, row.id)];
		const saved = block && (await pages.load(block, changes)).find(item => item.id === row.id);
		if (saved?.state === 'bound') verify.add(saved.id);
		if (saved && saved.state !== 'hidden') continue;
		local.set(row.id, row);
		if (!query.omitFolders && row.workspacePath && !folders.has(row.workspacePath)) folders.set(row.workspacePath, row);
	}
	const editing: HistoryRank[] = [];
	for (const id of query.editing ?? []) {
		const block = data.blocks[locate(data.blocks, id)];
		const row = block && (await pages.load(block, changes)).find(item => item.id === id);
		if (row?.state === 'bound') verify.add(row.id);
		if (row && row.state !== 'hidden') editing.push(row);
	}
	const more: string[] = [];
	const keys = new Map<string, HistoryRank>();
	const drafts = new Map<string, ConversationSummary>();
	for (const { best, scope, matches } of requested) {
		// 包括决定是否显示“更多”的第一行。上界在此之后的记录无法挤进本页。
		for (const row of best) if (row.state === 'bound') verify.add(row.id);
		// 与标签页一致，未落盘草稿在各自分组的已保存会话之后。
		const rows: HistoryRank[] = local.size ? [...best, ...[...local.values()].filter(matches)] : best;
		if (linked) rows.sort((a, b) => Number(linked.has(b.id)) - Number(linked.has(a.id)));
		if (rows.length > scope.limit) more.push(scope.group ?? '');
		const visible = rows.slice(0, scope.limit);
		for (const row of editing) if (matches(row) && !visible.some(other => other.id === row.id)) {
			const at = visible.findIndex(other => local.has(other.id)
				? !linked?.has(other.id) || !!linked?.has(row.id) : compare(row, other) < 0);
			visible.splice(at < 0 ? visible.length : at, 0, row);
		}
		for (const row of visible) {
			const draft = local.get(row.id);
			if (draft) drafts.set(row.id, draft);
			// 目录行只含排序键。冷核对或刚修正过的页已有文件版本，交给实际读取器校验。
			const block = !draft && !row.proof && data.blocks[locate(data.blocks, row.id)];
			const full = block && changes.blocks.get(block.key)?.find(item => item.id === row.id);
			keys.set(row.id, full || row);
		}
	}
	return { keys, drafts, more, verify, folders: [...folders.values()].sort(byRecent).map(row => row.workspacePath!) };
}

export interface HistoryProjection {
	keepBody(id: string): boolean;
	offer(row: ConversationSummary): void;
}

interface HistorySource {
	lock<T>(path: string, action: () => Promise<T>): Promise<T>;
	check(paths: string[]): string | undefined;
	ids(): Promise<Set<string>>;
	probe(previous: ReadonlyMap<string, HistoryRank | undefined>, signal: AbortSignal, listed?: boolean): Promise<Map<string, HistoryRank | undefined>>;
	project(candidates: ReadonlyMap<string, HistoryRank>, signal: AbortSignal, projection?: HistoryProjection): Promise<Map<string, HistoryRank>>;
	read(candidates: ReadonlyMap<string, HistoryRank>, signal: AbortSignal, previous?: ReadonlyMap<string, ConversationSummary>): Promise<Map<string, ConversationSummary>>;
}

type DirectChange = 'create' | 'archive' | 'compress';
export type OrderUpdate = 'defer' | 'remove' | 'root' | 'metadata'
	| { kind: DirectChange; rank(): Promise<RankUpdate | undefined> };

// 内存中只保留有限的待合并编号和排序键。同一运行环境中的窗口共用写入状态，跨窗口提交时
// 再用宿主提供的 Web Locks 串行化目录替换。标记以写入方区分，不能清理另一方的新写入。
const active = new Map<string, Set<Promise<unknown>>>();
const readers = new Map<string, Set<Set<string>>>();
const markerName = /^([a-z0-9-]+)\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:\.[0-9]+)?\.dirty$/iu;
// 前半段标识共享代次和写队列的运行环境，后半段区分其中的各个存储实例。
const realm = randomUUID().slice(0, 18);
const maxPending = 256;
const legacyCleanupLimit = 32;
const batchName = /^([a-zA-Z0-9-]+)\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([a-f0-9]{32})(?:\.([lu])([a-f0-9]{32}))?\.ids$/u;
// 每个写入方至多持有 16 个不可变的空标记。编号只在本运行环境存活，
// 其他运行环境由文件名确定需要核对的组，不必信任可能中断的追加内容。
const groupName = /^([a-f0-9])\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([a-f0-9]{32})\.([lu])([a-f0-9]{32})\.group$/u;
const sharedName = /^([a-f0-9])\.shared$/u;
interface WriteGroup {
	folder: string;
	name: string;
	ids: Set<string>;
	overflow: boolean;
	revision: number;
}
const liveGroups = new Map<string, WriteGroup>();
type ConfirmedMarks = ReadonlyMap<WriteGroup, number>;
type ResetWriter = (committed?: ConfirmedMarks) => void;
const writers = new Map<string, Set<ResetWriter>>();
// 仅供同一运行环境中已经开始监听同一物理目录的读者共享核对结果。
// 只传递目录摘要，不缓存会话、标题或文件版本。停止监听时撤销资格。
type Observer = (signature: string, pendingId: string) => void;
const observers = new Map<string, Set<Observer>>();
const markerOpenFlags = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const batchLimit = maxPending * (96 + 1 + 32 + 1);
const recordTag = (prefix: string, id: string) => hash(prefix + '\0' + id).slice(0, 32);

function validateMarker(stat: BigIntStats, batch: boolean) {
	if (!stat.isFile() || stat.nlink !== 1n || (process.getuid && (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o022n) !== 0n))
		|| (batch ? stat.size > BigInt(batchLimit) : stat.size !== 0n)) throw new Error('历史顺序写入标记无效。');
}

function markerVersion(stat: BigIntStats, batch: boolean) {
	validateMarker(stat, batch);
	return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.ctimeNs, stat.mtimeNs].join('/');
}

interface Pending {
	ids: string[];
	group?: number;
	exact?: boolean;
	local?: WriteGroup;
	localRevision?: number;
	previous?: readonly string[];
	batch?: true;
	tag?: string;
	unleased?: boolean;
	damaged?: boolean;
	unreadable?: boolean;
	removed?: boolean;
	name: string;
	owner?: string;
	identity?: string;
}

export function createHistoryOrder(root: string, source: HistorySource) {
	const folder = join(root, historyOrderFolder);
	const pending = join(folder, 'pending');
	const pages = createPages(folder);
	const key = folder;
	// 与旧版跨窗口锁命名保持一致。内存中的登记只与经过原路径检查的同一目录共享。
	const resource = 'scribe-order-' + hash(folder.toLowerCase());
	const rootName = basename(root);
	let lease: { owner: string; release: () => void } | undefined;
	let locks: LockManager | undefined;
	try { if (typeof navigator !== 'undefined') locks = navigator.locks; } catch { /* 宿主不提供跨窗口锁。 */ }
	const lock = <T>(action: () => Promise<T>) => source.lock(pages.catalog, async () => {
		if (!locks) return action();
		let entered = false;
		try {
			return await locks.request(resource, async () => {
				entered = true;
				return action();
			});
		} catch (error) {
			if (entered) throw error;
			// 不允许派生索引的宿主能力故障阻止原始记录写入，也不能重放已经开始的操作。
			locks = undefined;
			return action();
		}
	});
	const marked = new Set<string>();
	const ready = new Map<string, RankUpdate>();
	const batches = new Map<number, WriteGroup>();
	let lifetime: AbortController | undefined;
	let observing = false;
	let catalogExists = false;
	let unsafe = false;
	let closed = false;
	const check = () => source.check([root, folder, pending]);

	function touch(id: string, affectsOrder = true) {
		if (affectsOrder) ready.delete(id);
		for (const changed of readers.get(key) ?? []) changed.add(id);
	}

	// 只接受直接位于会话目录内、确实参与列表的文件。通知不触发 I/O 或预加载。
	const changedFiles = new Set<string>();
	const writingRanks = new Map<string, { kind: DirectChange; conflict: boolean }>();
	let unknownChanges = false;
	let lostNotifications = 0;
	let watching = false;
	let verifiedRevision = '';
	let verifiedPending = '';
	let previousLive = 0;
	let reviewedLegacyJournal = '';
	let reviewedDamage = '';
	let sampling: HistorySamples | undefined;
	let legacyOffset = 0;
	let attachWatcher: ((identity: string | undefined) => void) | undefined;
	let observer: Observer | undefined;
	function changedFile(name: string | null) {
		if (!name || name === '.' || name === '..' || name === rootName || isAbsolute(name) || name.includes('\uFFFD')) {
			lostNotifications++;
			unknownChanges = true;
			touch('');
			return;
		}
		const [id, file, nested] = name.split(/[\\/]/u, 3);
		if (!id || !conversationIdPattern.test(id) || nested || (!file && id === 'last-opened')) return;
		if (file === id + '.title' || file === id + '.shell-jobs.json') return touch(id, false);
		if (file && file.toLowerCase() !== aliasFile && (!file.startsWith(id + '.') ||
			!(/^(?:(?:seg\d+\.)?jsonl(?:\.(?:gz|br))?|goal\.json|archived|workspace\.json)$/u.test(file.slice(id.length + 1))))) return;
		const writing = writingRanks.get(id);
		if (writing && file) {
			// 自己改归档状态时，并发的日志、工作区修改不能跟着被确认。压缩同理。
			const expected = writing.kind === 'archive' ? file === id + '.archived'
				: writing.kind === 'compress' ? file.endsWith('.jsonl') || isArchive(file)
				: file === id + '.jsonl' || file === id + '.workspace.json';
			if (!expected) writing.conflict = true;
		}
		// 原始写入已有持久标记时，通知只需作废尚未提交的键并唤醒读取者。
		// 不让连续写入的不同会话占满专门用来追踪外部变化的集合。
		if (marked.has(id)) return touch(id);
		if (changedFiles.size >= maxPending && !changedFiles.has(id)) {
			lostNotifications++;
			unknownChanges = true;
		} else changedFiles.add(id);
		touch(id);
	}

	function observe() {
		if (observing) return () => {};
		lifetime = new AbortController();
		closed = false;
		observing = true;
		const local = writers.get(key) ?? new Set<ResetWriter>();
		local.add(resetMarks);
		writers.set(key, local);
		let watcher: FSWatcher | undefined;
		let watchedRoot: string | undefined;
		let disposed = false;
		function detach() {
			const previous = watcher;
			watcher = undefined;
			watchedRoot = undefined;
			watching = false;
			verifiedRevision = reviewedLegacyJournal = reviewedDamage = '';
			verifiedPending = '';
			previousLive = 0;
			sampling = undefined;
			const peers = observers.get(folder);
			if (observer && peers) {
				peers.delete(observer);
				if (!peers.size) observers.delete(folder);
			}
			observer = undefined;
			previous?.close();
		}
		// 首次历史查询取得目录身份后才开始监听。中断后不能继承旧核对结果。
		// 其他平台的递归监听会随目录数增长，保留按需核对。
		if (process.platform === 'darwin' || process.platform === 'win32') {
			attachWatcher = identity => {
				// 路径相同的目录也可能已经被整体换掉，原监听器仍指向旧目录。
				if (watcher && watchedRoot !== identity) {
					detach();
					changedFile(null);
				}
				if (disposed || watcher) return;
				try {
					if (!identity) return;
					const current: FSWatcher = watch(root, { recursive: true, persistent: false, encoding: 'utf8' },
						(_event, name) => { if (watcher === current) changedFile(name); });
					watcher = current;
					watchedRoot = identity;
					watching = true;
					verifiedRevision = '';
					const peers = observers.get(folder) ?? new Set<Observer>();
					observer = (signature, pendingId) => {
						if (watcher !== current || verifiedRevision || unknownChanges || unsafe) return;
						verifiedRevision = signature;
						verifiedPending = pendingId;
						sampling = undefined;
					};
					peers.add(observer);
					observers.set(folder, peers);
					const lost = () => {
						if (watcher !== current) return;
						detach();
						changedFile(null);
					};
					current.once('error', lost);
					current.once('close', lost);
				} catch {
					detach();
				}
			};
		}
		return () => {
			if (disposed) return;
			disposed = closed = true;
			observing = false;
			lifetime?.abort();
			local.delete(resetMarks);
			if (!local.size) writers.delete(key);
			attachWatcher = undefined;
			detach();
			// 已经开始的保存仍可落盘。最后一笔写入退出后才归还存活锁。
			releaseWhenDrained();
			changedFiles.clear();
			resetMarks();
		};
	}

	// 第一次登记时才申请。必须等宿主实际授予锁，才能让另一窗口据此判断写入方已退出。
	// 未注册观察、刚卸载或不支持 Web Locks 时也不冒用别的写入方的身份。
	async function writer() {
		if (lease) return lease.owner;
		const manager = locks;
		if (!manager) return;
		const generation = lifetime;
		const owner = realm + randomUUID().slice(18);
		let release!: () => void;
		let released = false;
		let granted = false;
		const heldUntilRelease = new Promise<void>(resolve => {
			release = () => { released = true; resolve(); };
		});
		const held = await new Promise<boolean>(resolve => {
			try {
				void manager.request(resource + '-' + owner, { ifAvailable: true }, token => {
					granted = !!token;
					resolve(!!token);
					if (token) return heldUntilRelease;
					return undefined;
				}).catch(() => {
					if (!granted) resolve(false);
					else if (!released && lease?.owner === owner) {
						// 宿主异常收回存活锁。其他窗口可能已经获得回收资格。
						release();
						lease = undefined;
						resetMarks();
					}
				});
			} catch { resolve(false); }
		});
		if (!held) return;
		// 申请期间卸载或重新打开时，旧操作仍可完成，但这把锁不能进入新窗口。
		if (observing && generation === lifetime && !closed) lease = { owner, release };
		else afterWrites(release);
		return owner;
	}

	function afterWrites(release: () => void) {
		const running = active.get(key);
		if (running?.size) void Promise.allSettled(running).then(release);
		else release();
	}

	function releaseWhenDrained() {
		if (!lease || observing) return;
		const previous = lease;
		lease = undefined;
		afterWrites(previous.release);
	}

	function possiblyWriting(item: Pending, busy: ReadonlySet<string>) {
		return !item.owner || busy.has(item.owner) || (item.unleased && !item.owner.startsWith(realm));
	}

	async function findWriters(items: Pending[], busy: Set<string>, signal: AbortSignal) {
		const foreign = new Set<string>();
		for (const item of items) {
			if (item.owner && !item.unleased && !item.owner.startsWith(realm) && !busy.has(item.owner)) foreign.add(item.owner);
		}
		if (!foreign.size) return;
		if (!locks) {
			for (const id of foreign) busy.add(id);
			return;
		}
		// 写入方先持有唯一的锁再创建标记，释放后不再复用这份身份。
		// 只读一次宿主的持锁列表，避免每个旧窗口各发起一次锁请求。
		if (foreign.size > 1) {
			try {
				const { held } = await locks.query();
				if (held && held.every(item => typeof item.name === 'string')) {
					const prefix = resource + '-';
					for (const info of held) {
						if (!info.name?.startsWith(prefix)) continue;
						const owner = info.name.slice(prefix.length);
						if (foreign.has(owner)) busy.add(owner);
					}
					return;
				}
			} catch { /* 宿主缺少完整列表时保留逐个确认。 */ }
		}
		const owners = foreign.values();
		async function inspect() {
			for (const id of owners) {
				signal.throwIfAborted();
				try {
					if (locks && await locks.request(resource + '-' + id, { ifAvailable: true }, held => !!held)) continue;
				} catch { /* 无法确认对方已退出。 */ }
				busy.add(id);
			}
		}
		await Promise.all(Array.from({ length: Math.min(foreign.size, 4) }, inspect));
		signal.throwIfAborted();
	}

	function resetMarks(committed?: ConfirmedMarks) {
		if (committed) {
			// 只确认快照看到的那一代登记。另一窗口未入快照的标记及其编号原样保留。
			let cleared = 0;
			let count = 0;
			for (const [index, group] of batches) {
				if (committed.get(group) !== group.revision) continue;
				group.ids.clear();
				group.overflow = false;
				count++;
				cleared |= 1 << index;
			}
			if (!cleared) return;
			if (count !== batches.size) {
				for (const id of marked) if (cleared & (1 << writeGroup(id))) {
					marked.delete(id);
					ready.delete(id);
				}
				return;
			}
			marked.clear();
			ready.clear();
			return;
		}
		if (batches.size) {
			// 文件丢失或登记失败时，不能只让发现问题的那个窗口放弃旧版本。
			verifiedRevision = '';
			sampling = undefined;
			if (observing) changedFile(null);
		}
		for (const group of batches.values()) if (liveGroups.get(group.name) === group) liveGroups.delete(group.name);
		batches.clear();
		ready.clear();
		marked.clear();
	}

	function clearMarks(committed?: ConfirmedMarks) {
		// 同一个库的写入者才能复用同一批标记。其他库的流式追加不受本次提交影响。
		for (const reset of writers.get(key) ?? []) reset(committed);
		if (!observing) resetMarks();
	}

	function rememberMarker(id: string) {
		if (closed || !observing || !batches.has(writeGroup(id))) return;
		if (marked.size >= maxPending && !marked.has(id)) {
			const evicted = marked.values().next().value!;
			marked.delete(evicted);
			ready.delete(evicted);
		}
		marked.add(id);
	}

	function register(group: WriteGroup, id: string) {
		group.revision++;
		if (group.overflow) return;
		group.ids.add(id);
		if (group.ids.size > maxPending / writerGroups) {
			group.ids.clear();
			group.overflow = true;
		}
	}

	async function mark(id: string) {
		if (!conversationIdPattern.test(id)) throw new Error('历史顺序编号无效。');
		const index = writeGroup(id);
		const current = batches.get(index);
		if (current) { register(current, id); return; }
		const generation = lifetime;
		const owner = await writer();
		const prefix = index.toString(16);
		const base = owner && prefix + '.' + owner + '.' + randomUUID().replaceAll('-', '');
		const name = base ? base + '.l' + recordTag(base, 'l') + '.group' : prefix + '.shared';
		const path = join(pending, name);
		// 没有存活锁时无法证明旧写入方已经退出。每组只保留一个共享标记，
		// 不向已有文件写数据，不取得其独占权，也不尝试回收。
		const file = await open(path, 'wx', 0o600).catch(async (error: unknown) => {
			if (owner || !(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
			validateMarker(await lstat(path, { bigint: true }), false);
			return undefined;
		});
		await file?.close();
		if (observing && !closed && generation === lifetime && (!owner || lease?.owner === owner)) {
			const group = { folder, name, ids: new Set([id]), overflow: false, revision: 1 };
			batches.set(index, group);
			if (owner) liveGroups.set(name, group);
		}
	}

	async function markerIdentity(item: Pending) {
		if (item.unreadable) return rootStamp(join(pending, item.name));
		return markerVersion(await lstat(join(pending, item.name), { bigint: true }), !!item.batch);
	}

	async function markers(): Promise<Pending[]> {
		const entries: Pending[] = [];
		for (const item of await readdir(pending, { withFileTypes: true })) {
			const shared = sharedName.exec(item.name);
			if (shared && item.isFile()) {
					const group = parseInt(shared[1]!, 16);
					const local = batches.get(group);
					entries.push({ ids: [], group, name: item.name, local,
						localRevision: local?.name === item.name ? local.revision : undefined });
				continue;
			}
			const grouped = groupName.exec(item.name);
			if (grouped) {
				const [, group, owner, nonce, mode, tag] = grouped;
				const local = liveGroups.get(item.name);
				if (!item.isFile() || (local?.folder !== folder && recordTag(group + '.' + owner + '.' + nonce, mode!) !== tag)) {
					throw new Error('历史顺序分组标记无效。');
				}
				const exact = local?.folder === folder && !local.overflow;
				entries.push({ ids: exact && local ? [...local.ids] : [], group: parseInt(group!, 16), name: item.name,
					owner, unleased: mode === 'u', exact, local, localRevision: local?.folder === folder ? local.revision : undefined });
				continue;
			}
			const match = batchName.exec(item.name);
			const old = match ?? markerName.exec(item.name);
			const id = old?.[1] ?? item.name;
			if (!item.isFile() || !conversationIdPattern.test(id)) throw new Error('历史顺序写入标记无效。');
			const mode = match?.[4], tag = match?.[5];
			if (mode && match && recordTag(id + '.' + match[2] + '.' + match[3], mode) !== tag) throw new Error('历史顺序批次名称无效。');
			entries.push({ ids: [id], name: item.name, owner: old?.[2], batch: match ? true : undefined, tag, unleased: mode === 'u' });
		}
		return entries;
	}

	async function readBatchMarker(item: Pending, signal: AbortSignal) {
		const file = await open(join(pending, item.name), constants.O_RDONLY | markerOpenFlags);
		try {
			const stat = await file.stat({ bigint: true });
			const identity = markerVersion(stat, true);
			// 固定本次可读长度。即使并发追加也不让读取突破批次上限。
			const bytes = Buffer.allocUnsafe(Number(stat.size));
			for (let at = 0; at < bytes.length;) {
				signal.throwIfAborted();
				const { bytesRead } = await file.read(bytes, at, bytes.length - at, at);
				if (!bytesRead) throw new Error('历史顺序批次读取中断。');
				at += bytesRead;
			}
			// 提交时统一比较路径与本句柄的身份。并发追加只使这一个批次重新读取。
			item.identity = identity;
			const lines = bytes.toString('utf8').split('\n');
			// 非完整的末行也可能恰好像一个合法编号。不能使用该编号或删除整个文件。
			if (lines.pop() !== '' || lines.length >= maxPending) { item.damaged = true; return; }
			let tag = item.tag;
			for (const line of lines) {
				const id = tag ? line.split('.', 1)[0]! : line;
				if (!conversationIdPattern.test(id)) { item.damaged = true; return; }
				if (tag) {
					tag = recordTag(tag, id);
					if (line !== id + '.' + tag) { item.damaged = true; return; }
				}
				item.ids.push(id);
			}
		} finally { await file.close(); }
	}

	async function clearMarker(item: Pending, signal: AbortSignal) {
		if (!item.owner || !item.identity || item.damaged || liveGroups.has(item.name)) return;
		if (await markerIdentity(item) !== item.identity) throw new Error('回收前历史顺序标记已变化。');
		signal.throwIfAborted();
		try {
			await unlink(join(pending, item.name));
			item.removed = true;
		} catch { /* 回收失败不确认删除，随后核实仍在原位的文件。 */ }
	}

	async function prepare(id: string) {
		const exists = check();
		if (!id) {
			if (!exists) catalogExists = false;
			else if (!catalogExists) catalogExists = !!await storageStat(pages.catalog);
			return catalogExists;
		}
		if (exists) return true;
		catalogExists = false;
		await ensurePrivateStoredDirectory(folder);
		await ensurePrivateStoredDirectory(pending);
		// 尚未建索引时只登记本次变化，首次查询自己建立目录。写入路径不枚举旧库。
		return true;
	}

	async function invalidate() {
		catalogExists = false;
		unsafe = true;
		clearMarks();
		try {
			check();
			// 登记彻底失败时才让其他窗口放弃旧索引，不移除已被替换或来源不明的文件。
			const revision = await rootStamp(pages.catalog);
			await pages.read();
			if (revision && revision === await rootStamp(pages.catalog)) await unlink(pages.catalog);
		} catch { /* 派生数据不可写时仍允许保存正文。 */ }
	}

	// 日常保存只留下少量已有的提示，不把跨窗口尚未核实的排序键写进共享目录。
	// 提示丢失或被淘汰时，磁盘标记仍在。查询会用实际文件核准后再提交。
	function stage(rank: RankUpdate) {
		if (unsafe || unknownChanges || !marked.has(rank.id) || (!('before' in rank) && !rank.proof)) return;
		ready.set(rank.id, rank);
		if (ready.size > 32) ready.delete(ready.keys().next().value!);
	}

	function candidate(id: string, row?: HistoryRank): HistoryRank | undefined {
		const hint = ready.get(id);
		if (!hint || !('before' in hint)) return hint;
		// 只有原版确为同一份单段日志时才复用压缩前的分组，安装后的版本仍交给原始读取器核对。
		if (!row || row.state || row.updatedAt !== hint.before || !hint.installed || row.proof?.parts !== 1
			|| row.proof.flags > 1 || row.proof.version !== hint.original) return;
		return { ...rankOf(row), updatedAt: hint.updatedAt, proof: { parts: 1, flags: firstBrotli, version: hint.installed } };
	}

	async function readOne(id: string, read: (capture?: HistoryCapture) => Promise<ConversationSummary | undefined>) {
		if (!marked.has(id) || active.has(key)) return read();
		const listeners = readers.get(key) ?? new Set<Set<string>>();
		const changed = new Set<string>();
		readers.set(key, listeners);
		listeners.add(changed);
		try {
			const capture: HistoryCapture = {};
			const row = await read(capture);
			if (row && !changed.has(id) && !changed.has('')) {
				changedFiles.delete(id);
				const rank = rankOf(row);
				rank.proof = capture.proof;
				stage(rank);
			}
			return row;
		} finally {
			listeners.delete(changed);
			if (!listeners.size) readers.delete(key);
		}
	}

	function change<T>(id: string, mode: OrderUpdate, action: () => Promise<T>): Promise<T> {
		if (mode === 'root' || mode === 'remove') {
			return source.lock(join(folder, 'structure'), () => track(id, mode, action));
		}
		return track(id, mode, action);
	}

	async function track<T>(id: string, mode: OrderUpdate, action: () => Promise<T>): Promise<T> {
		const generation = lifetime;
		const running = active.get(key) ?? new Set<Promise<unknown>>();
		active.set(key, running);
		touch(id, mode !== 'metadata');
		// 已登记写入复用标记。读取者在操作前后都能看到变更，只有提交和复核
		// 均成功、且不再有写入时才清空编号。流式追加不进入索引写队列。
		const reused = mode === 'defer' && marked.has(id);
		const registered = !reused && mode !== 'root' && mode !== 'metadata' && batches.get(writeGroup(id));
		if (mode === 'defer' && (reused || registered)) {
			if (registered) register(registered, id);
			let writing: Promise<T> | undefined;
			try {
				writing = action();
				running.add(writing);
				const result = await writing;
				if (!reused && generation === lifetime) rememberMarker(id);
				return result;
			} finally {
				touch(id, false);
				if (writing) running.delete(writing);
				if (!running.size) active.delete(key);
			}
		}
		let release!: () => void;
		const done = new Promise<void>(resolve => { release = resolve; });
		running.add(done);
		let stamp: string | undefined;
		let tracked = false;
		let cleanStart = false;
		try {
			if (mode === 'metadata') return await action();
			if (registered && typeof mode === 'object') {
				cleanStart = !marked.has(id) && !changedFiles.has(id);
				register(registered, id);
				tracked = true;
			} else await lock(async () => {
				try {
					if (mode !== 'root' && marked.has(id)) {
						if (mode === 'defer') return;
						marked.delete(id);
					} else {
						if (!await prepare(id)) return;
						if (mode !== 'root') {
							await mark(id);
							cleanStart = !changedFiles.has(id);
						}
					}
					if (mode === 'root' || mode === 'remove') stamp = await rootStamp(root);
					tracked = true;
				} catch { await invalidate(); }
			});
			const writing = tracked && typeof mode === 'object' ? { kind: mode.kind, conflict: false } : undefined;
			if (writing) writingRanks.set(id, writing);
			const result = await action();
			if (!tracked || generation !== lifetime || generation?.signal.aborted) return result;
			if (mode === 'defer') {
				changedFiles.delete(id);
				rememberMarker(id);
				return result;
			}
			try {
				// 日常写入不回放历史。只接受从本次操作直接取得的排序键。
				if (typeof mode === 'object') {
					if (!writing?.conflict) changedFiles.delete(id);
					const rank = await mode.rank();
					if (generation !== lifetime || generation?.signal.aborted) return result;
					rememberMarker(id);
					if (rank && !writing?.conflict && (!('before' in rank) || cleanStart) && !changedFiles.has(id)) stage(rank);
					return result;
				}
				await lock(async () => {
					check();
					const after = await rootStamp(root);
					// 删除与新增相同，保留编号交由读取者核实，避免移除同批其他会话的证据。
					if (catalogExists) await pages.moved(stamp!, after);
				});
			} catch { /* 标记留到下一次查询，写入成功与否只由原始记录决定。 */ }
			return result;
		} finally {
			// 开始通知可能已被读取者接收并用于一次局部核对。落盘或失败后再通知在途读取者。
			touch(id, false);
			if (typeof mode === 'object') writingRanks.delete(id);
			running.delete(done);
			if (!running.size) active.delete(key);
			release();
			releaseWhenDrained();
		}
	}

	// 查询只在取版本和提交时持有写锁。离线核对、读分页以及回放正文均在锁外进行。
	async function snapshot(rebuild: boolean) {
		const identity = source.check([root]);
		attachWatcher?.(identity);
		let writable = true;
		let revision = '', journal = '';
		let pendingId: string | undefined;
		let data: Directory | undefined;
		let pendingWrites: Pending[] = [];
		let connected = false;
		try {
			pendingId = check();
			if (identity) {
				revision = await rootStamp(pages.catalog);
				if (!rebuild && revision) data = await pages.read().catch(() => undefined);
				journal = await rootStamp(pending);
				if (!journal) {
					await ensurePrivateStoredDirectory(folder);
					await ensurePrivateStoredDirectory(pending);
					pendingId = check();
					journal = await rootStamp(pending);
					// 不能把刚创建的空标记目录当成没有未提交的更改。
					rebuild = true;
				}
				if (!pendingId || !journal) throw new Error('历史顺序标记目录已变化。');
				pendingWrites = await markers();
			} else writable = false;
		} catch { writable = false; }
		const stamp = await rootStamp(root);
		if (data) connected = await pages.current(data, stamp).catch(() => false);
		const fresh = !data;
		data ??= { stamp, locale: locale(), blocks: [] };
		const changes = edits();
		// 同一运行环境的另一个窗口也可能丢失了磁盘标记。不能在本窗口确认时
		// 让它忘掉尚未参与快照的编号。
		const present = new Set<string>();
		for (const item of pendingWrites) if (item.group !== undefined) present.add(item.name);
		let incomplete = false;
		if (writable) {
			for (const group of liveGroups.values()) if (group.folder === folder && !present.has(group.name)) incomplete = true;
			for (const group of batches.values()) if (!present.has(group.name)) incomplete = true;
		}
		const review = incomplete || !watching || !verifiedRevision || pages.signature(data) !== verifiedRevision || !connected
			|| pendingId !== verifiedPending || rebuild || unsafe || unknownChanges || !writable;
		// 目录版本只回答“成员可能变了吗”。内容是否被原地改写由每条记录的文件版本回答。
		const membership = incomplete || !data.members || !connected || data.members !== stamp || unsafe || unknownChanges || !writable;
		const oldInventory = data.members;
		data.stamp = stamp;
		const dirty = new Set(changedFiles);
		// 批次内容及旧标记由锁外的核对步骤补入。不可写时直接核对全部原始记录。
		// 即使外部移除了批次文件，本窗口仍有尚未确认的编号。
		for (const id of marked) dirty.add(id);
		if (incomplete) { clearMarks(); verifiedRevision = ''; sampling = undefined; }
		const peers = review && observer ? Array.from(observers.get(folder) ?? []).filter(peer => peer !== observer) : [];
		return { data, revision, journal, pendingId, dirty, pendingWrites, fresh, review, membership, oldInventory, peers, observer,
			busy: new Set<string>(), contested: new Set<string>(), uncertain: new Set<string>(), aliases: new Set<string>(),
			groups: new Set<number>(), live: new Set<number>(),
			retired: [] as Pending[], prepared: false, damage: '',
			writable: writable && !!stamp, changes, notifications: lostNotifications };
	}
	type Snapshot = Awaited<ReturnType<typeof snapshot>>;

	// 标记的身份检查和实际回收都在写锁外限量并发，避免阻塞其他窗口写正文。
	async function visitMarkers(view: Snapshot, items: Pending[], signal: AbortSignal, action: (item: Pending, signal: AbortSignal) => Promise<void>) {
		let cursor = 0;
		async function worker() {
			while (cursor < items.length) {
				signal.throwIfAborted();
				const item = items[cursor++]!;
				try { await action(item, signal); }
				catch { item.identity = undefined; }
			}
		}
		if (!items.length) return;
		if (!view.pendingId || check() !== view.pendingId) throw new Error('历史顺序标记目录已变化。');
		await Promise.allSettled(Array.from({ length: Math.min(items.length, 4) }, worker));
		signal.throwIfAborted();
	}

	async function prepareMarkers(view: Snapshot, signal: AbortSignal, changed?: Set<string>) {
		if (!view.writable || view.prepared) return;
		// 先确认哪些写入方已经退出。核对期间退出的仍按活跃处理，下次再回收。
		await findWriters(view.pendingWrites, view.busy, signal);
		signal.throwIfAborted();
		const inactive = view.pendingWrites.filter(item => !possiblyWriting(item, view.busy) && !liveGroups.has(item.name));
		const selected = new Set<Pending>();
		for (let i = 0; i < Math.min(legacyCleanupLimit, inactive.length); i++) {
			selected.add(inactive[(i + legacyOffset) % inactive.length]!);
		}
		legacyOffset = inactive.length ? (legacyOffset + selected.size) % inactive.length : 0;
		const known = !view.review && view.journal === reviewedLegacyJournal;
		// 活跃标记在两次查询中间消失，仍要覆盖该窗口退出前的最后一次写入。
		if (!view.review && !changed && previousLive) {
			for (let i = 0; i < writerGroups; i++) if (previousLive & (1 << i)) view.groups.add(i);
		}
		// 冷核对已覆盖所有来源，或上次已核对同一目录时，退出方的旧批次只需
		// 按本次清理额度打开。活跃批次和查询期间的追加仍须逐个核实。
		const batches = view.pendingWrites.filter(item => item.batch && !item.identity
			&& (changed || (!view.review && !known) || selected.has(item) || possiblyWriting(item, view.busy)));
		await visitMarkers(view, batches, signal, async (item, signal) => {
			try { await readBatchMarker(item, signal); }
			catch {
				signal.throwIfAborted();
				// 无法打开、过大或短读时不解释内容。只比较路径版本，禁止删除，
				// 其他正常批次仍须参与并发核对，不能整批退化成只看父目录时间。
				item.unreadable = item.damaged = true;
				item.identity = await markerIdentity(item);
			}
		});
		for (const item of batches) {
			if (!item.identity) {
				// 读取撞上追加，或上次中断留下不完整记录。不能确认的批次原样保留。
				if (changed) changed.add('');
				view.writable = false;
				view.review = view.membership = true;
				return;
			}
			if (item.damaged) continue;
			const previous = item.previous;
			// 已退出写入方的旧登记由本轮版本对照覆盖。在途追加、当前收到的通知和
			// 活跃写入方另行合入，不能让积压的旧编号强制重读已确认未变的文件。
			if ((view.review || known) && !changed && !previous) continue;
			const target = changed ?? view.dirty;
			let start = 0;
			if (previous) {
				if (previous.every((id, i) => item.ids[i] === id)) start = previous.length;
				else for (const id of previous) target.add(id);
			}
			for (let i = start; i < item.ids.length; i++) target.add(item.ids[i]!);
			item.previous = undefined;
		}
		const contested = view.contested;
		for (const item of view.pendingWrites) {
			if (!possiblyWriting(item, view.busy)) continue;
			for (const id of item.ids) {
				contested.add(id);
				if (!changed) view.dirty.add(id);
			}
		}
		// 半行、校验失败的文件不回收，也不用其内容排除任何会话。完整核对之后，
		// 仅对已退出写入方的同一份损坏文件记住版本，避免它让每次翻页都重扫。
		const damaged = view.pendingWrites.filter(item => item.damaged);
		view.damage = damaged.length ? hash(damaged.map(item => item.name + '/' + item.identity).sort().join('\n')) : '';
		if (view.damage && (view.damage !== reviewedDamage || damaged.some(item => contested.has(item.ids[0]!)))) {
			if (changed) changed.add('');
			view.review = view.membership = true;
		}
		// 老版本一条记录一个文件。查询前核对所有相关编号，但只为本次可回收的
		// 少量旧文件取得删除凭据。剩余文件在已验证且目录未变时无需再逐条探测。
		for (const item of view.pendingWrites) {
			if (item.group !== undefined) {
				if (item.exact) {
					for (const id of item.ids) (changed ?? view.dirty).add(id);
				} else {
					const active = possiblyWriting(item, view.busy);
					if (active) view.live.add(item.group);
					// 退出方的登记只有在来源已全部核对后才能略过。活动方始终复核。
					if (active || liveGroups.has(item.name) || !known) {
						view.groups.add(item.group);
					}
					// 未知编号可能是新成员，受控的根目录衔接并不能给出新编号。
					if (view.data.members !== view.data.stamp) view.membership = true;
				}
			} else if (!item.batch && !known && !view.review) view.dirty.add(item.ids[0]!);
		}
		const empty = [...selected].filter(item => !item.batch);
		await visitMarkers(view, empty, signal, async item => {
			item.identity = await markerIdentity(item);
		});
		if (empty.some(item => item.group !== undefined && !item.identity)) {
			// 不是约定的私有空文件，不能用文件名证明其覆盖范围，更不能删除。
			if (changed) changed.add('');
			view.review = view.membership = true;
		}
		view.retired = [...selected].filter(item => !item.damaged && item.identity);
		view.prepared = true;
	}

	async function recheckSources(view: Snapshot, changed: Set<string>, signal: AbortSignal, ids: ReadonlySet<string>) {
		if (!ids.size) return;
		const inputs = new Map<string, HistoryRank | undefined>();
		async function compare() {
			if (!inputs.size) return;
			// 同一活跃标记可跨多次追加复用，待核对目录的修改时间在此期间可以完全不变。
			for (const [id, row] of await source.probe(inputs, signal)) {
				const prior = inputs.get(id);
				// 没有稳定版本的上界仍需确认归档分组和可见性。相同的保守上界不会成为实际标题。
				if (prior?.state === 'bound' && !prior.proof && row && !row.proof && sameRank(prior, row)) continue;
				if (row || prior) changed.add(id);
			}
			inputs.clear();
		}
		const transient = new Set<string>();
		for (const id of ids) {
			signal.throwIfAborted();
			const block = view.data.blocks[locate(view.data.blocks, id)];
			let rows = block && view.changes.blocks.get(block.key);
			if (block && !rows) {
				rows = await pages.load(block, view.changes);
				if (!view.changes.created.has(block.key)) transient.add(block.key);
			}
			const row = rows?.find(item => item.id === id);
			if (!row || row.proof || row.state === 'bound') inputs.set(id, row);
			else {
				// 无法取得稳定文件版本的已解析记录不能直接跳过。只重新确认排序和可见性。
				const actual = (await source.project(new Map([[id, row]]), signal)).get(id);
				if (actual ? !sameRank(row, actual) : row.state !== 'hidden') changed.add(id);
			}
			if (inputs.size >= pageSize) await compare();
			if (transient.size > 4) {
				const first = transient.values().next().value!;
				view.changes.blocks.delete(first);
				transient.delete(first);
			}
		}
		await compare();
		for (const key of transient) view.changes.blocks.delete(key);
	}

	async function reconcile(view: Snapshot, signal: AbortSignal, invalid: Set<string>, changed?: ReadonlySet<string>, samples?: HistorySamples) {
		const { data, changes } = view;
		// 停机期间的通知不具备完整性保证。成员版本只用于避免重复列目录，
		// 不能让未列出来的原地改写跳过排序来源核对。
		let inventory = !changed && view.membership ? await source.ids() : undefined;
		// 最近打开的会话指针也会改变根目录时间。已列出的编号集合与上次完全
		// 相同，就不必为核对成员重新打开全部分页。任何局部增删都会撤销这份凭据。
		const names = inventory && hash([...inventory].sort().join('\0'));
		if (inventory && data.memberHash === names && !view.review) {
			data.members = data.stamp;
			inventory = undefined;
		}
		const remaining = inventory ?? changed ?? view.dirty;
		const inputs = new Map<string, HistoryRank | undefined>();
		const updates = new Map<string, HistoryRank | undefined>();
		async function probe() {
			if (!inputs.size) return;
			signal.throwIfAborted();
			for (const id of ready.keys()) {
				if (!inputs.has(id) || invalid.has(id) || view.contested.has(id)) continue;
				const rank = candidate(id, inputs.get(id));
				if (!rank?.proof) continue;
				inputs.set(id, rank);
				updates.set(id, rank);
			}
			if (invalid.size) for (const id of inputs.keys()) if (invalid.has(id)) inputs.set(id, undefined);
			for (const [id, row] of await source.probe(inputs, signal, !!inventory)) {
				updates.set(id, row);
				if (row && !row.proof) view.uncertain.add(id);
				else view.uncertain.delete(id);
			}
			inputs.clear();
		}
		if (!changed && (view.review || inventory || view.groups.size)) {
			let mask = 0;
			for (const group of view.groups) mask |= 1 << group;
			for (const block of data.blocks) {
				signal.throwIfAborted();
				if (view.notifications !== lostNotifications) return;
				if (!view.review && !inventory && block.writers !== undefined && !(block.writers & mask)) continue;
				const before = updates.size;
				const rows = await pages.load(block, changes);
				let writers = 0;
				for (const row of rows) {
					const dirty = view.dirty.delete(row.id);
					const group = (mask || block.writers === undefined) ? writeGroup(row.id) : -1;
					if (block.writers === undefined) writers |= 1 << group;
					if (view.live.has(group)) view.contested.add(row.id);
					if (inventory && !inventory.delete(row.id)) updates.set(row.id, undefined);
					else if (dirty || view.groups.has(group) || (view.review && (!samples || samples !== sampling || !samples.matches(row)))) {
						inputs.set(row.id, row);
					}
				}
				block.writers ??= writers;
				await probe();
				if (updates.size === before && !block.bounds && changes.blocks.size > 4) changes.blocks.delete(block.key);
			}
			if (inventory) data.members = data.stamp;
		}
		for (const id of remaining) {
			signal.throwIfAborted();
			if (view.live.size && view.live.has(writeGroup(id))) view.contested.add(id);
			const block = (changed || !inventory && !view.review) && data.blocks[locate(data.blocks, id)];
			inputs.set(id, block ? (await pages.load(block, changes)).find(row => row.id === id) : undefined);
			if (inputs.size >= pageSize) await probe();
		}
		await probe();
		signal.throwIfAborted();
		if (updates.size) await pages.replace(data, changes, updates);
		if (inventory) data.memberHash = names;
		invalid.clear();
	}

	// 排序上界可以持久化。即使清理了旧标记，未决行也会在以后可能进入某页时再次参与筛选。
	function resolved(view: Snapshot, candidate: HistoryRank, actual: Position | undefined): HistoryRank {
		const proof = candidate.proof;
		if (proof && (proof.flags & 4)) view.aliases.add(candidate.id);
		if (!proof) view.uncertain.add(candidate.id);
		if (actual && (actual.updatedAt > candidate.updatedAt
			|| !!actual.archived !== !!candidate.archived)) throw new HistoryChanged(candidate.id);
		return actual ? { ...rankOf(actual), proof }
			: { id: candidate.id, updatedAt: 0, archived: candidate.archived, proof, state: 'hidden' };
	}

	async function materialize(view: Snapshot, query: HistoryQuery, found: Map<string, ConversationSummary>,
		displayed: Map<string, ConversationSummary>) {
		const { signal } = query;
		const { data, changes } = view;
		// 先按实际分组收集每组的有序前缀。只暂留有机会入选的正文摘要，
		// 不猜可见行，也不提前读取标题和回执。最终读取时仍须核对完整的操作版本。
		if ((!query.omitFolders || query.scopes.some(scope => scope.paths)) && data.blocks.some(block => block.bounds)) {
			const pending = new Map<string, HistoryRank>();
			const { requested, compare, offer: consider } = ranking(query);
			for (const block of data.blocks) {
				for (const row of block.heads) if (!row.state) consider(row);
				if (!block.bounds) continue;
				signal.throwIfAborted();
				for (const row of await pages.load(block, changes)) {
					if (row.state === 'bound' && (!query.omitFolders || !!row.archived === query.archived)) pending.set(row.id, row);
				}
			}
			const bodies = new WeakMap<HistoryRank, ConversationSummary>();
			const ranks = await source.project(pending, signal, {
				keepBody(id) {
					const bound = pending.get(id)!;
					return !!bound.archived === query.archived && (!!query.editing?.has(id) || requested.some(({ best, scope }) =>
						scope.limit > 0 && (best.length < scope.limit || compare(bound, best[scope.limit - 1]!) < 0)));
				},
				offer(row) {
					if (query.editing?.has(row.id)) displayed.set(row.id, row);
					bodies.set(row, row);
					consider(row);
				},
			});
			for (const { best, scope } of requested) for (let i = 0; i < scope.limit && i < best.length; i++) {
				const body = bodies.get(best[i]!);
				if (body) displayed.set(body.id, body);
			}
			signal.throwIfAborted();
			for (const [id, row] of pending) pending.set(id, resolved(view, row, ranks.get(id)));
			await pages.replace(data, changes, pending);
		}

		for (;;) {
			signal.throwIfAborted();
			const selected = await select(data, pages, changes, query);
			// 多条目标回退连续落到页外时，只保留仍可能用于本页的完整摘要。
			if (found.size > 2 * (selected.keys.size + selected.verify.size + 1)) {
				for (const id of found.keys()) if (!selected.keys.has(id) && !selected.verify.has(id)) found.delete(id);
			}
			const visible = new Map<string, HistoryRank>();
			const unshown = new Map<string, HistoryRank>();
			for (const [id, rank] of selected.keys) {
				if (!selected.drafts.has(id) && (!found.has(id) || selected.verify.has(id))) visible.set(id, rank);
			}
			for (const id of selected.verify) {
				if (visible.get(id)?.proof) continue;
				const block = data.blocks[locate(data.blocks, id)];
				const candidate = block && (await pages.load(block, changes)).find(row => row.id === id);
				if (!candidate || candidate.state !== 'bound') throw new UnreadablePage();
				(visible.has(id) ? visible : unshown).set(id, candidate);
			}
			if (visible.size) {
				const rows = await source.read(visible, signal, displayed.size ? displayed : undefined);
				for (const id of visible.keys()) {
					const row = rows.get(id);
					if (row) found.set(id, row);
					else found.delete(id);
				}
			}
			// “更多”、草稿冲突等判定只需排序键。避免页外标题和回执的 I/O 或错误阻塞本页。
			const ranks = unshown.size ? await source.project(unshown, signal) : undefined;
			const fixes = new Map<string, HistoryRank>();
			for (const id of selected.verify) {
				const candidate = unshown.get(id) ?? visible.get(id)!;
				fixes.set(id, resolved(view, candidate, unshown.has(id) ? ranks?.get(id) : found.get(id)));
			}
			for (const [id, rank] of selected.keys) {
				if (selected.drafts.has(id) || fixes.has(id)) continue;
				const row = found.get(id);
				// 已确认的行与真实摘要冲突，不能把偶然读到的结果当成已验证的排序键。
				if (!row || !sameRank(rank, row)) throw new HistoryChanged(id);
			}
			// 重新选择只发生在提交之前。可见结果和“更多”均已由实际摘要确认。
			if (fixes.size) {
				await pages.replace(data, changes, fixes);
				continue;
			}
			const rows: ConversationSummary[] = [];
			for (const id of selected.keys.keys()) {
				const row = selected.drafts.get(id) ?? found.get(id);
				if (row) rows.push(row);
			}
			return { rows, more: selected.more, folders: selected.folders };
		}
	}

	// 对整个目录只读一次成员。追加不会改变目录时间，另以有界并发比较各批次身份。
	// 仅追加时既不重新枚举目录，也不让已经比过的文件在同一轮再查一次。
	async function current(view: Snapshot, changed?: Set<string>) {
		if (view.notifications !== lostNotifications || view.data.stamp !== await rootStamp(root)) return false;
		if (!view.writable && !view.journal) return true;
		try {
			if (check() !== view.pendingId) return false;
			if (view.revision !== await rootStamp(pages.catalog)) return false;
			const journal = await rootStamp(pending);
			if (!view.writable) return journal === view.journal;
			const moved = journal !== view.journal;
			if (moved && (!journal || !changed)) return false;
			let next = view.pendingWrites;
			let modified = false;
			if (moved && changed) {
				const previous = new Map(next.map(item => [item.name, item]));
				next = await markers();
				if (journal !== await rootStamp(pending)) return false;
				for (const [i, item] of next.entries()) {
					const known = previous.get(item.name);
					if (known) next[i] = known;
					else {
						if (item.group !== undefined) return false;
						changed.add(item.ids[0]!);
						modified = true;
					}
					previous.delete(item.name);
				}
				for (const item of previous.values()) {
					if (item.group !== undefined) return false;
					for (const id of item.ids) changed.add(id);
					modified = true;
				}
			}
			const batches = next.filter(item => item.batch && item.identity);
			for (let begin = 0; begin < batches.length; begin += 4) {
				const group = batches.slice(begin, begin + 4);
				const versions = await Promise.all(group.map(markerIdentity));
				for (const [i, item] of group.entries()) {
					if (versions[i] === item.identity) continue;
					if (!changed) return false;
					// 保留完整前缀供锁外比较。不能继承旧批次的删除凭据。
					item.previous = item.ids;
					item.ids = [item.ids[0]!];
					item.identity = undefined;
					item.damaged = false;
					item.unreadable = false;
					changed.add(item.ids[0]!);
					modified = true;
				}
			}
			// 成员名完全相同但目录已更换，旧式空标记也可能被同名重建。
			if (moved && !modified) return false;
			if (modified) {
				view.pendingWrites = next;
				view.journal = journal;
				view.prepared = false;
			}
			return true;
		} catch { return false; }
	}

	async function cleanup(view: Snapshot, retired: Pending[], signal: AbortSignal) {
		if (retired.length) {
			await visitMarkers(view, retired, signal, clearMarker);
			const journal = await rootStamp(pending);
			const names = new Set(await readdir(pending));
			const pendingWrites: Pending[] = [];
			for (const item of view.pendingWrites) {
				if (item.removed) continue;
				// 消失、重建、额外出现的标记均不能随本轮清理一起确认。
				if (!names.delete(item.name)) return false;
				pendingWrites.push(item);
			}
			if (names.size) return false;
			for (const item of retired) {
				if (item.removed) continue;
				if (!item.identity || (!item.batch && await markerIdentity(item) !== item.identity)) return false;
			}
			view.pendingWrites = pendingWrites;
			view.journal = journal;
		}
		return true;
	}

	function needsSave({ fresh, oldInventory, data, changes }: Snapshot) {
		return fresh || oldInventory !== data.members || changes.created.size > 0 || changes.replaced.size > 0;
	}

	async function publish(view: Snapshot, changed: Set<string>, signal: AbortSignal) {
		const { data, changes, fresh } = view;
		if (!view.writable) return;
		const save = needsSave(view);
		try {
			let retired: Pending[] | undefined;
			if (save || view.retired.length) {
				const uncertainGroups = new Set(Array.from(view.uncertain, writeGroup));
				retired = view.retired.filter(item => item.group === undefined
					? !item.ids.some(id => view.uncertain.has(id)) : !uncertainGroups.has(item.group));
				signal.throwIfAborted();
				if (changed.size) return;
				if (!view.pendingId || check() !== view.pendingId) throw new Error('历史顺序标记目录已变化。');
				if (save) {
					await pages.save(data, changes, fresh, signal);
					view.revision = await rootStamp(pages.catalog);
				}
				// 锁外只清理已退出的写入方。活跃窗口的标记仍可安全复用。
				if (save || retired.length) for (const other of readers.get(key) ?? []) if (other !== changed) other.add('');
			}
			return retired;
		} catch {
			signal.throwIfAborted();
			unsafe = true;
			view.writable = false;
			verifiedRevision = '';
			return;
		}
	}

	// 清理结束前不发布可复用的核对结果。新写入、失去监听或读者取消均不能提前确认。
	function accept(view: Snapshot) {
		sampling = undefined;
		const stable = observer === view.observer && view.writable && view.notifications === lostNotifications;
		if (stable && writers.has(key) && view.pendingWrites.length) {
			const committed = new Map<WriteGroup, number>();
			let uncertain = 0;
			for (const id of view.uncertain) uncertain |= 1 << writeGroup(id);
			for (const item of view.pendingWrites) {
				if (item.group === undefined || !item.local || item.localRevision === undefined || (uncertain & (1 << item.group))) continue;
				committed.set(item.local, item.localRevision);
			}
			if (committed.size) clearMarks(committed);
		}
		if (!watching || !stable || !view.pendingId) {
			verifiedRevision = reviewedLegacyJournal = reviewedDamage = '';
			return;
		}
		verifiedRevision = pages.signature(view.data) ?? '';
		verifiedPending = view.pendingId;
		previousLive = 0;
		for (const group of view.live) previousLive |= 1 << group;
		catalogExists = true;
		unsafe = false;
		changedFiles.clear();
		unknownChanges = view.uncertain.size > maxPending;
		if (!unknownChanges) for (const id of view.uncertain) changedFiles.add(id);
		reviewedLegacyJournal = verifiedRevision && !view.live.size && !view.contested.size && !view.uncertain.size ? view.journal : '';
		reviewedDamage = reviewedLegacyJournal ? view.damage : '';
		if (reviewedLegacyJournal) for (const peer of view.peers) peer(verifiedRevision, view.pendingId);
	}

	async function waitFor(writes: Set<Promise<unknown>>, signal: AbortSignal) {
		signal.throwIfAborted();
		await new Promise<void>(resolve => {
			const resume = () => {
				signal.removeEventListener('abort', resume);
				resolve();
			};
			signal.addEventListener('abort', resume, { once: true });
			void Promise.allSettled(writes).then(resume);
		});
	}

	async function page(query: HistoryQuery): Promise<HistoryPage> {
		if (lifetime) query = { ...query, signal: AbortSignal.any([query.signal, lifetime.signal]) };
		query.signal.throwIfAborted();
		if (!watching) attachWatcher?.(source.check([root]));
		// 同一运行环境并发首次打开时，只让一位读者执行冷核对。独立的读取队列不阻塞写入。
		return watching && !verifiedRevision
			? source.lock(join(folder, 'review'), () => readPage(query))
			: readPage(query);
	}

	async function readPage(query: HistoryQuery): Promise<HistoryPage> {
		const { signal } = query;
		signal.throwIfAborted();
		const changed = new Set<string>();
		const listeners = readers.get(key) ?? new Set<Set<string>>();
		readers.set(key, listeners);
		listeners.add(changed);
		const displayed = new Map(query.previous?.rows.map(row => [row.id, row] as const));
		const found = new Map<string, ConversationSummary>();
		const invalid = new Set<string>();
		let view: Snapshot | undefined;
		let rebuild = false;
		let conflicts = 0;
		try {
			for (;;) {
				signal.throwIfAborted();
				const running = active.get(key);
				if (running?.size) { await waitFor(running, signal); continue; }
				if (conflicts > 12) throw new Error('历史记录仍在变更，请稍后重试。');
				let reconciled = false;
				try {
					if (!view) {
						// 上次核对发现的变化可能没有第二次文件通知。重取快照不能把它们清掉。
						if (changed.has('')) verifiedRevision = reviewedLegacyJournal = reviewedDamage = '';
						else for (const id of changed) invalid.add(id);
						changed.clear();
						found.clear();
						view = await lock(() => snapshot(rebuild));
						rebuild = false;
						signal.throwIfAborted();
						if (changed.has('')) { view = undefined; conflicts++; continue; }
						const samples = watching && view.review && !view.fresh && view.writable && !unknownChanges && !unsafe
							? new HistorySamples(pageSize) : undefined;
						if (samples) sampling = samples;
						try {
							await prepareMarkers(view, signal);
							if (changed.has('')) { view = undefined; conflicts++; continue; }
							for (const id of invalid) view.dirty.add(id);
							await reconcile(view, signal, invalid, undefined, view.writable && !view.damage ? samples : undefined);
						} finally {
							if (sampling === samples) sampling = undefined;
							samples?.clear();
						}
					} else if (changed.size) {
						if (!await lock(() => current(view!, changed)) || changed.has('')) {
							changed.add('');
							view = undefined;
							displayed.clear();
							conflicts++;
							continue;
						}
						await prepareMarkers(view, signal, changed);
						if (changed.has('')) { view = undefined; displayed.clear(); conflicts++; continue; }
						const ids = new Set(changed);
						changed.clear();
						for (const id of ids) { found.delete(id); displayed.delete(id); }
						await reconcile(view, signal, invalid, ids);
					}
					if (changed.size) { conflicts++; continue; }
					reconciled = true;
					const result = await materialize(view, query, found, displayed);
					// 活跃外窗可以沿用同一标记继续写正文。若要落盘或清理，把这次核对放到
					// 慢操作之后。独立读取的附件映射仍须在提交前确认。
					const late = view.contested.size > 0 && view.writable && (needsSave(view) || view.retired.length > 0);
					if (!late) for (const id of view.aliases) view.contested.add(id);
					if (!changed.size) await recheckSources(view, changed, signal, late ? view.aliases : view.contested);
					const captured = view;
					const status = await lock(async () => {
						signal.throwIfAborted();
						if (!await current(captured, changed)) return 'restart';
						if (changed.size || active.has(key)) return 'changed';
						const retired = await publish(captured, changed, signal);
						return changed.size || active.has(key) ? 'restart' : { retired };
					});
					signal.throwIfAborted();
					if (typeof status === 'object') {
						reconciled = false;
						if (status.retired && !await cleanup(captured, status.retired, signal)) changed.add('');
						if (late && !changed.size) await recheckSources(captured, changed, signal, captured.contested);
						if (status.retired && !changed.size && !await current(captured)) changed.add('');
						if (!changed.size && !active.has(key)) {
							signal.throwIfAborted();
							accept(captured);
							return result;
						}
					}
					if (status !== 'changed') {
						if (status === 'restart') changed.add('');
						view = undefined;
						displayed.clear();
					}
				} catch (error) {
					signal.throwIfAborted();
					if (error instanceof HistoryChanged) {
						invalid.add(error.id);
						if (reconciled && view) {
							changed.add(error.id);
							conflicts++;
							continue;
						}
					} else if (error instanceof UnreadablePage && !view?.fresh) {
						// 另一窗口可能刚替换了分页。先重取它的新版本，确属损坏才从元数据重建。
						rebuild = !!view && await lock(() => current(view!));
					} else if (!changed.size && (!view || await lock(() => current(view!)))) throw error;
					view = undefined;
					displayed.clear();
				}
				conflicts++;
			}
		} finally {
			listeners.delete(changed);
			if (!listeners.size) readers.delete(key);
		}
	}

	function reclaim(current: () => boolean) {
		return lock(async () => {
			const identity = source.check([root, folder]);
			if (identity) await pages.reclaim(() => current() && source.check([root, folder]) === identity);
		});
	}

	return { change, page, observe, reclaim, get sampling() { return sampling; }, readOne };
}

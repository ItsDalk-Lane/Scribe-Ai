import { detachInheritedGrant, inheritedMemoryFilter, inheritedMessages } from '../context/memoryHistory';
import { byRecent, createHistoryOrder, HistoryChanged, type HistoryCapture, type HistoryProof, type HistoryProjection, type HistoryRank, type OrderUpdate } from './historyOrder';
import { conversationPreview, latestConversationReply } from '../conversationReply';
import { conversationDiagnosticName, conversationDirectory, conversationIdPattern as idPattern, runProgressFilename } from './paths';
import { aliasFile, assetPaths, copyConversationAssets, loadAssetPaths, projectAssetPaths, saveAssetPaths } from './conversationAssets';
import { ensurePrivateStoredDirectory, openStoredFile, readStoredJson, storageStat, writeStoredText as writeAtomically } from './jsonFile';
import { readConversationDetail } from './conversationDetails';
import { validWorkspace, type WorkspaceRecord } from '../workspace';
import { recordConversationVersion, sameConversation } from '../conversationVersion';
import { createHash, randomUUID, type Hash } from 'node:crypto';
import { Buffer, isUtf8 } from 'node:buffer';
import { constants, lstatSync, realpathSync, type Dirent, type Stats } from 'node:fs';
import { access, link, lstat, mkdir, open, readdir, realpath, rm, unlink } from 'node:fs/promises';
import { createBrotliCompress } from 'node:zlib';
import { archiveBlocks, archiveDecoder, archiveDigest, archiveFlag, archiveSuffix, firstBrotli, inflate, isArchive, recordBlockBytes, textCompression } from './conversationArchive';
import { pipeline } from 'node:stream/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseChatGoal } from '../../interaction/chatGoal';
import { matchesApprovedPlan, parsePlanMarkdown, planRevision, submittedPlan } from '../../interaction/chatPlan';
import type { PlanDraft } from '../../interaction/chatPlan';
import { SAVED_SHELL_JOB_LIMIT } from '../../tools/external/shellJobs';
import type { SavedShellJob } from '../../tools/external/shellJobs';
import { sameVersion } from '../../tools/support/pathUtils';
import { ConversationPublicationError, MissingConversationError } from '../../types';
import type { ConversationEntry, ConversationSnapshot, ConversationStore, ConversationSummary, HistorySummary, QueuedMessage, SavedSubagentEntry, SessionHeader, TaskRequest } from '../../types';
import {
	ConversationRecordError, isMainEntry, isQueueEntry, isSavedShellJob, isSkippableType, isSubagentEntry, isSubagentReportEntry,
	parseConversationEntry, parseSavedShellJobs, RECORD_VERSION,
	createConversationReplay, replayConversation, replayQueueEntry, SAVED_SHELL_JOBS_FILE_LIMIT, visibilityOf,
} from './taskStore';
import { draftImagePaths, savedImagePaths, retainedImagePaths } from './retainedImages';
import { removeConversationSpills } from '../../tools/support/spillCleanup';
import { createSubagentRecordIndex } from './subagentRecords';
import { sameQueuedDestination } from '../settings/modelConnection';
import { ChatTaskBoard } from './chatTasks';
import type { ChatTask } from './chatTasks';
import { conversationPlanFilename, conversationPlanPrefix } from './paths';
import { isSavedVideoJob, parseVideoJobs, VIDEO_JOBS_LIMIT, VIDEO_JOBS_SUFFIX } from './mediaVideoRecords';
import type { SavedVideoJob } from './mediaVideoRecords';
import { collectModelTrace, type TracePosition } from './modelTrace';
import { decodeTraceIndex, readTraceDetails, traceIndexVersion, type TraceIndexEntry } from './traceIndex';
import { ContentWriter, contentReader, diagnosticMetadata, isDeltaLine, isSharedLine, segmentByteLimit as SEGMENT_LIMIT } from './sharedContent';

const titleLimit = 120;
const goalSuffix = '.goal.json';
const goalSizeLimit = 1024 * 1024;
const planSizeLimit = 16_000;
const planFileLimit = planSizeLimit * 4 + 64;
const planDraftMarker = '<!-- scribe-saved-plan: draft -->\n';
const planSubmittedMarker = '<!-- scribe-saved-plan: submitted -->\n';
const writeQueue = new Map<string, Promise<unknown>>();
const deletedLogs = new Set<string>();
const taskSubscribers = new Map<string, Set<() => void>>();
const subagentIndexes = new Map<string, ReturnType<typeof createSubagentRecordIndex>>();
const noFollow = constants.O_NOFOLLOW ?? 0;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const segmentPattern = /^(.+?)(?:\.seg(\d+))?\.jsonl(\.(?:gz|br))?$/u;

/** 第一段沿用原名，后续段加 .segN；归档段再加 .br，兼容旧 .gz。 */
function segmentName(id: string, index: number): string {
	return index <= 1 ? `${id}.jsonl` : `${id}.seg${index}.jsonl`;
}

/** 只有第一段代表一段对话；后续段和归档段不能当成独立会话。 */
function primaryId(name: string): string | undefined {
	const match = segmentPattern.exec(name);
	return match && !match[2] ? match[1] : undefined;
}

function fileExists(path: string): Promise<boolean> {
	return lstat(path).then(() => true, () => false);
}

/** 按序找出这段对话已有的分段（明文或归档）。缺号即到此为止。 */
async function segmentsFor(path: string, listed?: readonly (Dirent | string)[]): Promise<string[]> {
	const directory = dirname(path);
	const id = basename(path).slice(0, -6);
	const files = listed ?? await readdir(directory).catch((error: unknown) => {
		if (isMissing(error)) return [];
		throw error;
	});
	const indexed = new Map<number, string>();
	for (const entry of files) {
		const file = typeof entry === 'string' ? entry : entry.name;
		const match = segmentPattern.exec(file);
		if (!match || match[1] !== id) continue;
		const index = match[2] ? Number(match[2]) : 1;
		if (!Number.isSafeInteger(index) || index < 1 || (index === 1 && match[2])) throw new ConversationRecordError('对话分段编号无效。');
		// 发布到核验完成之间两个文件可能同时存在。明文优先于 Gzip，Gzip 优先于 Brotli。
		const previous = indexed.get(index);
		if (!previous || archiveFlag(file) < archiveFlag(previous)) indexed.set(index, file);
	}
	const paths = [];
	for (let index = 1; index <= indexed.size; index++) {
		const file = indexed.get(index);
		if (!file) throw new ConversationRecordError('对话记录缺少分段。');
		paths.push(join(directory, file));
	}
	return paths;
}

function exactDirectory(path: string): boolean {
	// macOS 原生解析可一次检查完整路径。实际拼写或 Unicode 规范化不同时仍按原规则判断。
	if (process.platform === 'darwin') {
		try { if (realpathSync.native(path) === path) return true; }
		catch { /* 原生解析不可用时继续执行原检查。 */ }
	}
	return realpathSync(path) === path;
}

function checkId(id: string): void {
	if (!idPattern.test(id)) throw new Error('对话编号无效。');
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

// 旧记录允许损坏的可选字段回退。权限、打开失败、版本冲突等不能持久化成“没有这个字段”。
class InvalidSummaryMetadata extends Error {}
function optionalMetadata(error: unknown) {
	if (!(error instanceof InvalidSummaryMetadata || error instanceof SyntaxError)) throw error;
	return undefined;
}

async function enqueue<T>(path: string, write: () => Promise<T>): Promise<T> {
	const key = path.toLowerCase();
	const pending = writeQueue.get(key) ?? Promise.resolve();
	const next = pending.catch(() => {}).then(write);
	writeQueue.set(key, next);
	try {
		return await next;
	} finally {
		if (writeQueue.get(key) === next) writeQueue.delete(key);
	}
}

async function regularFileStat(file: FileHandle) {
	const stat = await file.stat();
	if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) throw new Error('对话记录的存储位置无效。');
	return stat;
}

async function openRegularFile(path: string, flags = constants.O_RDONLY) {
	const file = await open(path, flags | noFollow | (constants.O_NONBLOCK ?? 0), 0o600);
	try {
		return { file, stat: await regularFileStat(file) };
	} catch (error) {
		await file.close();
		throw error;
	}
}

function openIfExists(path: string) {
	return openRegularFile(path).catch((error: unknown) => {
		if (isMissing(error)) return undefined;
		throw error;
	});
}

async function readSmallText(path: string, limit: number): Promise<string | undefined> {
	const opened = await openIfExists(path);
	if (!opened) return undefined;
	try {
		return opened.stat.size <= limit ? (await opened.file.readFile('utf8')).trim() : undefined;
	} finally {
		await opened.file.close();
	}
}

async function readPointer(path: string): Promise<string | undefined> {
	const id = await readSmallText(path, 100);
	return id && idPattern.test(id) ? id : undefined;
}

async function unlinkIfExists(path: string): Promise<void> {
	try {
		await unlink(path);
	} catch (error) {
		if (!isMissing(error)) throw error;
	}
}

// 同次列表内可以并行打开小文件。大记录和解压流轮流解码，避免同时拼接多条长消息。
type PageBase = { version: string; title: string; workspacePath?: string; endpointsOnly?: boolean };
interface SummaryRead {
	signal?: AbortSignal;
	rankOnly?: boolean;
	expected?: ReadonlyMap<string, HistoryRank>;
	projection?: HistoryProjection;
	capture?: HistoryCapture;
	bases?: WeakMap<ConversationSummary, PageBase>;
	previous?: ReadonlyMap<string, ConversationSummary>;
	large?: Promise<void>;
}

interface RecordReadOptions {
	fullDiagnostics?: boolean;
	counter?: { n: number };
	onLine?: (path: string, offset: number, bytes: number) => void;
	signal?: AbortSignal;
	summary?: ReturnType<typeof createSummary>;
	aliasesPresent?: boolean;
}

/** 观察者同步消费一条已核验的记录。只有明确返回 false 才会停止，包括所有后续分段。 */
type RecordVisitor = (entry: ConversationEntry) => void | false;

/** 短读只推进实际读到的字节。原先声明的范围突然消失时，不能把部分记录当作成功恢复。 */
async function readRange(file: FileHandle, buffer: Buffer, position: number, length: number) {
	for (let offset = 0; offset < length;) {
		const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset);
		if (!bytesRead) throw new ConversationRecordError('对话记录在读取期间被截断。');
		offset += bytesRead;
	}
	return length === buffer.length ? buffer : buffer.subarray(0, length);
}

interface BlockReadOptions {
	position?: number;
	counter?: { n: number };
	onLine?: (offset: number, bytes: number) => void;
	archived?: string;
	aliases?: ReadonlyMap<string, string>;
	signal?: AbortSignal;
	fullDiagnostics?: boolean;
	inspect?: (line: string) => void;
}

async function scanBlocks(file: FileHandle, size: number, visit: RecordVisitor, options: BlockReadOptions = {}): Promise<boolean> {
	const { counter = { n: 0 }, onLine, archived, aliases, signal, fullDiagnostics = true, inspect } = options;
	let position = options.position ?? 0;
	let lineStart = position;
	let decoder: TextDecoder | undefined;
	let parts: string[] | undefined;
	// 归档只能向前解压。保留本段已经过的块供回读，明文段则直接按位置读取。
	const blocks: { start: number; chunk: Buffer }[] = [];
	const restore = contentReader(async (start, length) => {
		signal?.throwIfAborted();
		const bytes = Buffer.allocUnsafe(length);
		if (!archived) return readRange(file, bytes, start, length);
		let used = 0;
		for (const block of blocks) {
			const from = start + used - block.start;
			if (from >= block.chunk.length) continue;
			if (from < 0) break;
			used += block.chunk.copy(bytes, used, from, from + length - used);
			if (used === length) return bytes;
		}
		throw new ConversationRecordError('对话归档缺少共享内容。');
	});
	async function consume(chunk: Buffer): Promise<boolean> {
		signal?.throwIfAborted();
		if (archived && position < SEGMENT_LIMIT) blocks.push({ start: position, chunk });
		let from = 0;
		for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, from)) {
			let line: string;
			if (parts && decoder) {
				// 空尾片也要结束解码，避免残缺的 UTF-8 字节进入下一行。
				const tail = decoder.decode(chunk.subarray(from, end));
				if (parts.length === 1) line = parts[0]! + tail;
				else {
					parts.push(tail);
					line = parts.join('');
				}
				parts = undefined;
			} else line = chunk.toString('utf8', from, end);
			from = end + 1;
			const number = ++counter.n;
			onLine?.(lineStart, position + from - lineStart);
			if (isSharedLine(line) || isDeltaLine(line)) {
				try {
					const metadata = fullDiagnostics || isDeltaLine(line) ? undefined : diagnosticMetadata(line);
					line = metadata ?? await restore(line, lineStart);
				} catch (error) {
					signal?.throwIfAborted();
					throw Object.assign(new ConversationRecordError(`无法读取对话记录的第 ${number} 行。共享内容校验失败。`), { cause: error });
				}
			}
			lineStart = position + from;
			if (inspect) inspect(/\\(?:u[0-9a-fA-F]{4}|\/)/u.test(line) ? JSON.stringify(JSON.parse(line)) : line);
			const entry = parseConversationEntry(line, number, true);
			if (entry && visit(aliases?.size ? projectAssetPaths(entry, aliases) : entry) === false) return false;
		}
		position += chunk.length;
		if ((archived || position < size) && from < chunk.length) {
			decoder ??= new TextDecoder('utf-8', { ignoreBOM: true });
			(parts ??= []).push(decoder.decode(from ? chunk.subarray(from) : chunk, { stream: true }));
		}
		return true;
	}
	if (archived) {
		let reading = true;
		await inflate(file, archived, async chunk => { if (reading) reading = await consume(chunk); });
		if (inspect && lineStart !== position) throw new ConversationRecordError('归档末行不完整，保留附件。');
		return reading;
	}
	if (position >= size) return true;
	const buffer = Buffer.allocUnsafe(Math.min(recordBlockBytes, size - position));
	while (position < size) {
		const chunk = await readRange(file, buffer, position, Math.min(buffer.length, size - position));
		if (!await consume(chunk)) return false;
	}
	if (inspect && lineStart !== position) throw new ConversationRecordError('对话末行不完整，保留附件。');
	return true;
}

async function scanConversation(paths: string[], visit: RecordVisitor, { counter = { n: 0 }, onLine, signal, summary, aliasesPresent, fullDiagnostics = false }: RecordReadOptions = {}) {
	if (!paths.length) return;
	const directory = dirname(paths[0]!);
	const privateDirectory = basename(directory) === 'subagents' ? dirname(directory) : directory;
	const aliases = aliasesPresent === false ? undefined : await loadAssetPaths(privateDirectory);
	// 与逐条回放相同：读取或解码失败时仍报告关闭错误，调用方已拒绝记录时保留拒绝原因。
	let rejected = false;
	const consume: RecordVisitor = entry => {
		try { return visit(entry); }
		catch (error) { rejected = true; throw error; }
	};
	for (const original of paths) {
		signal?.throwIfAborted();
		let path = original;
		let opened = await openIfExists(path);
		// 枚举后恰好完成归档，或旧 Gzip 已转换成 Brotli。不得跳过中间段。
		if (!opened && !isArchive(path)) {
			path = original + '.gz';
			opened = await openIfExists(path);
		}
		if (!opened && path.endsWith('.gz')) {
			path = path.slice(0, -3) + '.br';
			opened = await openIfExists(path);
		}
		if (!opened) {
			if (!isArchive(original) && paths.length === 1) return;
			throw new ConversationRecordError('对话记录缺少分段。');
		}
		const archived = isArchive(path) ? path : undefined;
		const { file, stat } = opened;
		if (summary) {
			summary.file = stat;
			summary.aliased = Boolean(aliases?.size);
			summary.version += fileVersion(stat);
		}
		const report = onLine && ((offset: number, bytes: number) => onLine(path, offset, bytes));
		let release: (() => void) | undefined;
		try {
			const read = summary?.read;
			if (read && (archived || stat.size > recordBlockBytes)) {
				const previous = read.large;
				read.large = new Promise<void>(resolve => { release = resolve; });
				if (previous) await previous;
				signal?.throwIfAborted();
			}
			if (!await scanBlocks(file, stat.size, consume, { counter, onLine: report, archived, aliases, signal, fullDiagnostics })) return;
		} finally {
			release?.();
			if (rejected) {
				try { await file.close(); } catch { /* 保留回放错误。 */ }
			} else await file.close();
		}
	}
}

// 两个投影共用原始事件。先取列表字段，再让完整回放处理编辑、截断与队列变更。
async function replayRecords(id: string, paths: string[], summary?: ReturnType<typeof createSummary>, fullDiagnostics = false) {
	const replay = createConversationReplay(id);
	let populated = false;
	await scanConversation(paths, entry => {
		populated = true;
		summary?.observe(entry);
		replay.observe(entry);
	}, { summary, fullDiagnostics });
	const snapshot = replay.finish();
	// 占位文件和未写完的首行都没有可回放的记录，不能当作已保存的空会话。
	if (populated && !snapshot.runs.length && !snapshot.queue?.length && !snapshot.subagents?.length) snapshot.emptySaved = true;
	return snapshot;
}

/** 上一段末尾的序号与体积，决定新段从哪里接上、以及要不要换段。 */
async function segmentTail(path: string): Promise<{ seq: number; size: number }> {
	if (isArchive(path)) {
		const { file, stat } = await openRegularFile(path);
		try {
			// 只记每行的序号前缀和最后一个非空行的位置，不展开整份归档。
			const head = Buffer.allocUnsafe(64);
			let used = 0;
			let number = 1;
			let seq = 1;
			let content = false;
			await inflate(file, path, chunk => {
				for (let from = 0; from < chunk.length;) {
					const newline = chunk.indexOf(10, from);
					const end = newline < 0 ? chunk.length : newline;
					if (used < head.length) used += chunk.copy(head, used, from, Math.min(end, from + head.length - used));
					if (!content) {
						for (let i = from; i < end; i++) if (chunk[i]! > 32) { content = true; break; }
					}
					if (newline < 0) break;
					if (content) seq = (sequenceAfter(head.subarray(0, used)) ?? number + 1) - 1;
					number++;
					content = false;
					used = 0;
					from = newline + 1;
				}
			});
			if (content) seq = (sequenceAfter(head.subarray(0, used)) ?? number + 1) - 1;
			return { seq, size: stat.size };
		} finally { await file.close(); }
	}
	const opened = await openIfExists(path);
	if (!opened) return { seq: 0, size: 0 };
	try {
		return { seq: await nextSeq(opened.file, opened.stat.size) - 1, size: opened.stat.size };
	} finally { await opened.file.close(); }
}

export async function verifyConversationBody(path: string, id: string): Promise<void> {
	if (isArchive(path)) {
		await replayRecords(id, [path], undefined, true);
		return;
	}
	const { file, stat } = await openRegularFile(path);
	try {
		if (stat.size) {
			const last = Buffer.alloc(1);
			if ((await file.read(last, 0, 1, stat.size - 1)).bytesRead !== 1 || last[0] !== 10) throw new Error('迁移后的对话末行不完整。');
		}
		const replay = createConversationReplay(id);
		await scanBlocks(file, stat.size, replay.observe);
		replay.finish();
	} finally { await file.close(); }
}

async function readAllRecords(paths: string[]): Promise<ConversationEntry[]> {
	const entries: ConversationEntry[] = [];
	await scanConversation(paths, entry => { entries.push(entry); }, { fullDiagnostics: true });
	return entries;
}

async function readThroughTask(paths: string[], id: string, taskId: string) {
	const entries = await readAllRecords(paths);
	let found = -1;
	entries.forEach((entry, index) => {
		if (entry.type !== 'start') return;
		if (entry.task.request.conversationId !== id) throw new Error('任务不属于此对话。');
		// 改写只追加截断，同一任务可能留下已被丢弃的旧起点；以最后一次为准。
		if (entry.task.id === taskId) found = index;
	});
	if (found === -1) throw new Error('对话中找不到这条消息。');
	const live = await replayConversation(id, entries);
	if (!live.runs.some(({ state }) => state.taskId === taskId)) throw new Error('对话中找不到这条消息。');
	// 回放完毕才收缩这份独立读取的数组。保留目标任务之后对其正文生效的截断标记。
	let length = 0;
	let pastTask = false;
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i]!;
		if (i > found && entry.type === 'start') pastTask = true;
		if (pastTask && !(entry.type === 'truncate-from' && entry.taskId === taskId && entry.messageId !== undefined)) continue;
		if (isQueueEntry(entry)) continue;
		if (entry.type === 'start' || entry.type === 'messages') {
			delete entry.consumedQueueIds;
			delete entry.consumedAt;
			delete entry.consumedVia;
		}
		entries[length++] = entry;
	}
	entries.length = length;
	return { entries, manualCompaction: live.manualCompaction };
}

const envelopeKeys = ['seq', 'at', 'rv', 'vis', 'sk'] as const;

/** 信封写在行首，续写时只读一小段就能接上序号。 */
function serialize(entries: ConversationEntry[], firstSeq = 1, writer = new ContentWriter(), offset = 0): string {
	const at = Date.now();
	return entries.map((entry, index) => {
		const payload: Record<string, unknown> = { ...entry };
		for (const key of envelopeKeys) delete payload[key];
		const row = {
			seq: firstSeq + index, at: entry.at ?? at, rv: RECORD_VERSION, vis: visibilityOf(entry.type), sk: isSkippableType(entry.type), ...payload,
		} as ConversationEntry;
		const line = writer.encode(row, JSON.stringify(row), offset);
		offset += Buffer.byteLength(line) + 1;
		return line;
	}).join('\n') + '\n';
}

async function countLines(file: FileHandle, size: number): Promise<number> {
	const buffer = Buffer.allocUnsafe(Math.min(recordBlockBytes, size));
	let total = 0;
	for (let position = 0; position < size;) {
		const chunk = await readRange(file, buffer, position, Math.min(buffer.length, size - position));
		position += chunk.length;
		for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, at + 1)) total++;
	}
	return total;
}

function sequenceAfter(head: Buffer) {
	const match = /^\{"seq":(\d+)/u.exec(head.toString('utf8', 0, 64));
	return match ? Number(match[1]) + 1 : undefined;
}

/** 接上最后一条完整记录的序号；旧记录没有序号时按行号续接。 */
async function nextSeq(file: FileHandle, end: number): Promise<number> {
	if (end <= 0) return 1;
	const buffer = Buffer.allocUnsafe(Math.min(recordBlockBytes, end));
	let position = end - 1;
	let start = 0;
	while (position > 0) {
		const from = Math.max(0, position - buffer.length);
		const newline = (await readRange(file, buffer, from, position - from)).lastIndexOf(10);
		if (newline >= 0) { start = from + newline + 1; break; }
		position = from;
	}
	const head = await readRange(file, buffer, start, Math.min(64, end - start));
	// shortcut: 旧对话首次追加时全扫一次行号，之后记录自带序号就不再扫。
	return sequenceAfter(head) ?? await countLines(file, end) + 1;
}

const appendFlags = constants.O_RDWR | constants.O_CREAT | constants.O_APPEND;

/** 修复残行。通常一次尾读就同时包含行尾与序号，长记录和旧格式沿用向前查找。 */
async function appendPosition(file: FileHandle, stat: Stats, path: string) {
	let buffer = Buffer.allocUnsafe(Math.min(stat.size, 4096));
	let position = stat.size;
	while (position > 0) {
		const start = Math.max(0, position - buffer.length);
		const tail = await readRange(file, buffer, start, position - start);
		const newline = tail.lastIndexOf(10);
		if (newline >= 0) {
			position = start + newline + 1;
			const previous = tail.subarray(0, newline).lastIndexOf(10);
			if (position === stat.size && (previous >= 0 || start === 0)) {
				const firstSeq = sequenceAfter(tail.subarray(previous + 1, newline));
				if (firstSeq !== undefined) return { position, firstSeq };
			}
			break;
		}
		position = start;
		if (position > buffer.length && buffer.length < recordBlockBytes) buffer = Buffer.allocUnsafe(Math.min(position, recordBlockBytes));
	}
	if (position !== stat.size) {
		// Windows 的追加句柄没有截断权限，改经同一文件的普通写句柄清掉残行。
		const repair = await openRegularFile(path, constants.O_RDWR);
		try {
			if (fileVersion(repair.stat) !== fileVersion(stat)) throw new Error('修复残行前对话记录已变化。');
			await repair.file.truncate(position);
		} finally {
			await repair.file.close();
		}
	}
	return { position, firstSeq: await nextSeq(file, position) };
}

// 只在同一段同一版本上续用。序列化开始便取出，整批同步成功后才能放回。
const writers = new Map<string, { version: string; writer: ContentWriter }>();

async function takeWriter(path: string, file: FileHandle, stat: Stats, end: number) {
	const cached = writers.get(path);
	writers.delete(path);
	if (cached && end === stat.size && cached.version === fileVersion(stat)) return cached.writer;
	const writer = new ContentWriter();
	if (end && end <= SEGMENT_LIMIT) {
		const data = await readRange(file, Buffer.allocUnsafe(end), 0, end);
		if (!isUtf8(data)) return writer;
		for (let from = 0; from < end;) {
			const newline = data.indexOf(10, from);
			if (newline < 0) throw new ConversationRecordError('对话记录的末行不完整。');
			try { writer.seed(data.toString('utf8', from, newline), from, data); }
			catch {
				// 重建可选缓存失败不应挡住已在运行的任务收尾。原始行不变，回放仍会准确报错。
				return new ContentWriter();
			}
			from = newline + 1;
		}
	}
	return writer;
}

async function rememberWriter(path: string, file: FileHandle, writer: ContentWriter, size: number) {
	const stat = await file.stat().catch(() => undefined);
	if (!stat || stat.size !== size || size > SEGMENT_LIMIT) return;
	if (writers.size >= 4) writers.delete(writers.keys().next().value!);
	writers.set(path, { version: fileVersion(stat), writer });
}

async function appendRecords(path: string, entries: ConversationEntry[], header: (() => Promise<SessionHeader>) | undefined,
	segments: string[], stopping?: Hash, created?: { stat?: Stats }): Promise<void> {
	const last = segments.at(-1);
	// 归档段不续写；能续写的段先修尾行，再判断加上这批会不会超上限。
	if (last && !isArchive(last)) {
		const opened = await openRegularFile(last, constants.O_RDWR | constants.O_APPEND);
		try {
			const { position, firstSeq: next } = await appendPosition(opened.file, opened.stat, last);
			// 刚换段就退出，可能只留下空文件或不完整的段头。修复后必须接上前一段。
			const firstSeq = !position && segments.length > 1
				? (await segmentTail(segments[segments.length - 2]!)).seq + 1 : next;
			if (!position && segments.length > 1 && firstSeq === 1) throw new ConversationRecordError('对话记录缺少上一段的序号。');
			const lead: ConversationEntry[] = position ? [] : segments.length > 1
				? [{ type: 'segment', segment: segments.length, firstSeq }] : header ? [await header()] : [];
			const writer = await takeWriter(last, opened.file, opened.stat, position);
			const body = serialize(lead.length ? [...lead, ...entries] : entries, firstSeq, writer, position);
			const end = position + Buffer.byteLength(body);
			if (!entries.length || position === 0 || end <= SEGMENT_LIMIT) {
				if (body.trim()) {
					await opened.file.appendFile(body, 'utf8');
					await opened.file.sync();
					stopping?.update(body);
					await rememberWriter(last, opened.file, writer, end);
				}
				return;
			}
		} finally { await opened.file.close(); }
	}
	const previous = last ? await segmentTail(last) : { seq: 0, size: 0 };
	const index = segments.length + 1;
	const target = join(dirname(path), segmentName(basename(path).slice(0, -6), index));
	const opened = await openRegularFile(target, appendFlags | constants.O_EXCL);
	try {
		const firstSeq = previous.seq + 1;
		// 第一段以会话头开头，后续段以段记录开头，读取时按序拼回同一条流水。
		const lead: ConversationEntry[] = segments.length
			? [{ type: 'segment', segment: index, firstSeq }] : header ? [await header()] : [];
		const batch = [...lead, ...entries];
		if (!batch.length) return;
		const writer = new ContentWriter();
		const body = serialize(batch, firstSeq, writer);
		await appendSegmentBody(opened.file, body, index === 1 ? created : undefined);
		stopping?.update(body);
		await rememberWriter(target, opened.file, writer, Buffer.byteLength(body));
	} finally { await opened.file.close(); }
}

async function appendSegmentBody(file: FileHandle, body: string, created?: { stat?: Stats }) {
	await file.appendFile(body, 'utf8');
	await file.sync();
	// 只有本次写入句柄的版本才能用于新建分组。
	if (created) {
		const stat = await file.stat().catch(() => undefined);
		if (stat?.nlink === 1 && stat.size === Buffer.byteLength(body)) created.stat = stat;
	}
}

/** 仅在异常路径回读。内容或路径发生变化时，不能确认成功，也不能按未创建重试。 */
async function publicationState(path: string, body: string): Promise<'present' | 'absent' | 'unknown'> {
	try {
		const opened = await openIfExists(path);
		if (!opened) return 'absent';
		try {
			if (opened.stat.size !== Buffer.byteLength(body) || await opened.file.readFile('utf8') !== body) return 'unknown';
		} finally { await opened.file.close(); }
		return sameVersion(await lstat(path), opened.stat) ? 'present' : 'unknown';
	} catch { return 'unknown'; }
}

function fileVersion(stat: Stats) {
	return stat.dev + '/' + stat.ino + '/' + stat.size + '/' + stat.mtimeMs + '/' + stat.ctimeMs + ';';
}

// 中断可能发生在独占安装归档与解除临时文件名之间。只恢复同一私有目录内
// 唯一的这一对名字。恢复后仍须通过普通文件检查和逐字节回读才能处理明文。
async function existingArchive(target: string, checkCurrent: () => void) {
	try { return await openIfExists(target); }
	catch (error) {
		const installed = await lstat(target, { bigint: true });
		if (!installed.isFile() || !installed.ino || installed.nlink !== 2n || (process.getuid
			&& (installed.uid !== BigInt(process.getuid()) || (installed.mode & 0o077n) !== 0n))) throw error;
		checkCurrent();
		const directory = dirname(target);
		if (!exactDirectory(directory)) throw error;
		const prefix = basename(target) + '-';
		const sameLink = async (file: string) => {
			const stat = await lstat(file, { bigint: true });
			return stat.isFile() && stat.nlink === 2n && stat.dev === installed.dev && stat.ino === installed.ino
				&& stat.ctimeNs === installed.ctimeNs && stat.mtimeNs === installed.mtimeNs && stat.size === installed.size;
		};
		for (const name of await readdir(directory)) {
			if (!name.startsWith(prefix) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/u.test(name.slice(prefix.length))) continue;
			const path = join(directory, name);
			if (!await sameLink(path)) continue;
			checkCurrent();
			if (!await sameLink(target) || !await sameLink(path)) throw error;
			await unlink(path);
			return await openRegularFile(target);
		}
		throw error;
	}
}

// 两条安装路径都只写自己独占创建的文件。复制回退同样按块写入，不跟随替换后的路径。
async function writeArchive(input: FileHandle, output: FileHandle, original: Stats, sourcePath?: string) {
	const source = archiveBlocks(input);
	const write = async (chunks: AsyncIterable<Buffer>) => {
		for await (const chunk of chunks) await output.writeFile(chunk);
	};
	if (!sourcePath) await pipeline(source, write);
	else if (isArchive(sourcePath)) await pipeline(source, archiveDecoder(sourcePath), createBrotliCompress(textCompression), write);
	else await pipeline(source, createBrotliCompress(textCompression), write);
	// 列表按末段修改时间排序，压缩不能把旧会话变成最近会话。
	await output.utimes(original.atimeMs / 1000, original.mtimeMs / 1000);
	await output.sync();
	return output.stat();
}

/** 压缩和回读都分块进行。只核对最终装好的单链接文件，核对成功前始终保留原件。 */
async function archiveSegment(path: string, checkCurrent: () => void, expected?: Stats) {
	checkCurrent();
	const source = await openRegularFile(path);
	const gzip = path.endsWith('.gz');
	const target = (gzip ? path.slice(0, -3) : path) + '.br';
	const temporary = target + '-' + randomUUID() + '.tmp';
	let created: Stats | undefined;
	try {
		if (expected && fileVersion(expected) !== fileVersion(source.stat)) throw new Error('归档前对话记录已变化。');
		// 强退可能留下半行或尚未写入段头的空文件。保留可写段，让续写流程修复尾部并接回原序号。
		const size = source.stat.size;
		if (!size || (!gzip && (await readRange(source.file, Buffer.allocUnsafe(1), size - 1, 1))[0] !== 10)) return;
		// 上一版归档可能尚未完成。避免移除明文后把不确定的旧段重新暴露为当前段。
		if (!gzip && await storageStat(path + '.gz')) return;
		const originalBody = gzip ? await archiveDigest(source.file, path) : undefined;
		if (originalBody && originalBody.last !== 10) return;
		const existing = await existingArchive(target, checkCurrent);
		let written: Stats | undefined;
		if (!existing) {
			const output = await openRegularFile(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
			created = output.stat;
			let packed: Stats;
			try { packed = await writeArchive(source.file, output.file, source.stat, path); }
			finally { await output.file.close(); }
			if (fileVersion(await lstat(path)) !== fileVersion(source.stat)
				|| fileVersion(await lstat(temporary)) !== fileVersion(packed)) throw new Error('归档期间对话记录已变化。');
			checkCurrent();
			try {
				// 目标已经存在时绝不替换。硬链接的创建和解除会改变 ctime，因此在此之后才核对正文。
				await link(temporary, target);
			} catch (error) {
				if (!(error instanceof Error && 'code' in error)
					|| !['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'ENOSYS'].includes(String(error.code))) throw error;
				const input = await openRegularFile(temporary);
				try {
					if (fileVersion(input.stat) !== fileVersion(packed)) throw new Error('归档临时文件已变化。');
					checkCurrent();
					const copy = await openRegularFile(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
					try { written = await writeArchive(input.file, copy.file, source.stat); }
					finally { await copy.file.close(); }
				} finally { await input.file.close(); }
			}
			if (!written) {
				const current = await lstat(temporary);
				if (!current.isFile() || current.nlink !== 2 || current.dev !== packed.dev || current.ino !== packed.ino
					|| current.size !== packed.size || current.mtimeMs !== packed.mtimeMs) throw new Error('归档临时文件已变化。');
				checkCurrent();
				await unlink(temporary);
				created = undefined;
				written = packed;
			}
		}
		const verify = async (check: Awaited<ReturnType<typeof openRegularFile>>) => {
			try {
				if (written && (written.dev !== check.stat.dev || written.ino !== check.stat.ino
					|| written.size !== check.stat.size || written.mtimeMs !== check.stat.mtimeMs)) throw new Error('已安装的归档已变化。');
				if (originalBody) {
					// Gzip 不能按解压偏移随机访问。两份归档分别解压，核对完整字节数和 SHA-256。
					const restored = await archiveDigest(check.file, target);
					if (restored.size !== originalBody.size || restored.hash !== originalBody.hash) throw new Error('转存后的归档与原文不一致。');
				} else {
					let position = 0;
					const buffer = Buffer.allocUnsafe(recordBlockBytes);
					await inflate(check.file, target, async chunk => {
						for (let offset = 0; offset < chunk.length;) {
							const length = Math.min(buffer.length, chunk.length - offset);
							const raw = await readRange(source.file, buffer, position, length);
							if (raw.compare(chunk, offset, offset + length) !== 0) throw new Error('归档后的对话记录与原文不一致。');
							position += length;
							offset += length;
						}
					});
					if (position !== source.stat.size) throw new Error('归档后的对话记录长度与原文不一致。');
				}
				if (fileVersion(await lstat(path)) !== fileVersion(source.stat)
					|| fileVersion(await lstat(target)) !== fileVersion(check.stat)) throw new Error('归档期间对话记录已变化。');
				if (expected && check === existing && check.stat.mtimeMs !== source.stat.mtimeMs) {
					// 上次复制中断时，先证实内容相同才恢复末段排序时间。时间变动之后重新打开并核对。
					checkCurrent();
					await check.file.utimes(check.stat.atimeMs / 1000, source.stat.mtimeMs / 1000);
					await check.file.sync();
					written = await check.file.stat();
				}
				return check.stat;
			} finally { await check.file.close(); }
		};
		let verified = await verify(existing ?? await openRegularFile(target));
		if (existing && written) verified = await verify(await openRegularFile(target));
		const installed = await lstat(target);
		if ((!gzip && await storageStat(path + '.gz')) || !installed.isFile() || installed.nlink !== 1 || fileVersion(installed) !== fileVersion(verified)
			|| fileVersion(await lstat(path)) !== fileVersion(source.stat)) throw new Error('归档期间对话记录已变化。');
		checkCurrent();
		await unlink(path);
		return { original: source.stat, installed };
	} finally {
		try { await source.file.close(); }
		finally {
			if (created) {
				const current = await storageStat(temporary);
				if (current?.isFile() && current.nlink === 1 && current.dev === created.dev && current.ino === created.ino) {
					await unlinkIfExists(temporary);
				}
			}
		}
	}
}

async function readQueued(paths: string[], id: string): Promise<Map<string, QueuedMessage>> {
	const queue = new Map<string, QueuedMessage>();
	await scanConversation(paths, entry => replayQueueEntry(id, queue, entry));
	return queue;
}

async function readSubagentIndex(paths: string[], id: string) {
	const index = createSubagentRecordIndex(id);
	await scanConversation(paths, entry => index.observe(entry));
	return index;
}

function findQueued(queue: Map<string, QueuedMessage>, messageId: string): QueuedMessage {
	const message = queue.get(messageId);
	if (!message) throw new Error('找不到排队消息。');
	return message;
}

function consumeQueued(entries: ConversationEntry[], queue: Map<string, QueuedMessage>, { messages, fifo }: {
	messages: QueuedMessage[]; fifo?: boolean;
}): ConversationEntry[] {
	const [first, ...remaining] = entries;
	if (first?.type !== 'start' && first?.type !== 'messages') throw new Error('排队消息缺少已发送的记录。');
	const ids = messages.map(({ id }) => id);
	if (new Set(ids).size !== ids.length) throw new Error('排队消息重复。');
	const queuedTarget = messages[0]?.request.target;
	const startedTarget = first.type === 'start' ? first.task.request.target : undefined;
	const matches = first.type === 'start'
		? ids.length === 1 && first.task.request.instruction === messages[0]?.request.instruction
			&& startedTarget?.kind === queuedTarget?.kind && startedTarget?.id === queuedTarget?.id && startedTarget?.label === queuedTarget?.label
		: messages.every(({ id, request }) => !request.target
			&& first.messages.some((message) => message.role === 'user' && message.id === `steer:${id}`));
	if (!matches) throw new Error('记录与排队消息不匹配。');
	if (fifo && Array.from(queue.keys()).slice(0, ids.length).some((id, index) => id !== ids[index])) {
		throw new Error('排队消息的顺序已经变更。');
	}
	for (const message of messages) {
		const current = findQueued(queue, message.id);
		if (!sameQueuedDestination(current.destination, message.destination) || !sameQueuedDestination(current.pdfDestination, message.pdfDestination)
			|| !sameQueuedDestination(current.fileDestination, message.fileDestination)
			|| JSON.stringify(current.request) !== JSON.stringify(message.request)) {
			throw new Error('排队消息已经变更。');
		}
	}
	// 与开始任务或插话正文写在同一行，重开时不会只恢复其中一半。
	return [{ ...first, consumedQueueIds: ids, consumedAt: Date.now(), consumedVia: first.type === 'start' ? 'task' as const : 'steer' as const }, ...remaining];
}

// 只取标题需要的前缀。长指令里的空白可能跨越整个分块，不能先截断再折叠。
function automaticTitle(instruction: string) {
	if (instruction.length <= 160) return instruction.trim().replace(/\s+/g, ' ').slice(0, 80);
	let title = '';
	let pendingSpace = false;
	for (let i = 0; i < instruction.length && title.length < 80; i++) {
		const char = instruction[i]!;
		if (/\s/u.test(char)) { pendingSpace = Boolean(title); continue; }
		if (pendingSpace) title += ' ';
		if (title.length < 80) title += char;
		pendingSpace = false;
	}
	return title;
}

/** 列表与完整回放可以同时观察同一条原始记录。由此保留编辑前的首标题和队列语义。 */
function createSummary(id: string, read?: SummaryRead, rankOnly = read?.rankOnly) {
	let latestReply: string | undefined;
	let kind: ConversationSummary['kind'];
	let workspacePath: string | undefined;
	let firstTitle: string | undefined;
	let hasSideRecords = false;
	let hasHeader = false;
	let hasRecords = false;
	let lastStatus: ConversationSummary['status'] = 'idle';
	const observe = (entry: ConversationEntry) => {
		if (entry.type === 'session' || entry.type === 'segment') hasHeader = true;
		else hasRecords = true;
		if ((entry.type === 'start' && entry.task.request.conversationKind === 'dialog')
			|| (entry.type === 'queue-add' && entry.message.request.conversationKind === 'dialog')) kind = 'dialog';
		if (isQueueEntry(entry)) return;
		if (entry.type === 'start') {
			firstTitle ??= rankOnly ? '' : automaticTitle(entry.task.request.instruction);
			lastStatus = 'interrupted';
			const workspace = entry.task.request.workspace;
			workspacePath = workspace?.mode === 'directory' ? workspace.path : undefined;
		} else if (entry.type === 'messages' && !rankOnly) latestReply = latestConversationReply(entry.messages) ?? latestReply;
		else if (entry.type === 'finish') {
			lastStatus = entry.status;
			if (!rankOnly && entry.partial?.trim()) latestReply = conversationPreview(entry.partial);
		}
		else if (entry.type === 'side-file' || entry.type === 'side-usage') hasSideRecords = true;
	};
	const finish = (updatedAt: number, first?: QueuedMessage) => {
		const summary = (instruction: string, status: ConversationSummary['status'] = 'idle') =>
			({ id, ...(kind && { kind }), title: instruction, updatedAt,
				status, ...(workspacePath && !kind && { workspacePath }), ...(latestReply && { latestReply }) });
		if (firstTitle === undefined && first?.request.workspace?.mode === 'directory') workspacePath = first.request.workspace.path;
		return firstTitle !== undefined ? summary(firstTitle, lastStatus) : first ? summary(rankOnly ? '' : automaticTitle(first.request.instruction))
			: (hasHeader && !hasRecords) || hasSideRecords ? summary('未命名对话') : undefined;
	};
	return { observe, finish, read, file: undefined as Stats | undefined, version: '', aliased: false };
}

// 只为当前操作分发少量并行 I/O，不为目录中每个条目建立一个等待中的 Promise。
async function readBatch<T>(items: Iterable<T>, consume: (item: T) => Promise<void>, signal?: AbortSignal) {
	const iterator = items[Symbol.iterator]();
	let stopped = false;
	async function worker() {
		try {
			while (!stopped) {
				signal?.throwIfAborted();
				const item = iterator.next();
				if (item.done) return;
				await consume(item.value);
			}
		} catch (error) { stopped = true; throw error; }
	}
	const results = await Promise.allSettled([worker(), worker(), worker(), worker()]);
	for (const result of results) if (result.status === 'rejected') throw result.reason;
}

async function conversationSummary(paths: string[], id: string, aliasesPresent: boolean, batch?: SummaryRead, requireEmptyQueue = false): Promise<ConversationSummary | undefined> {
	const last = paths.at(-1);
	if (!last) return undefined;
	const read = paths.length > 1 ? [paths[0]!, last] : paths;
	const keepBody = !aliasesPresent && batch?.projection?.keepBody(id);
	const summary = createSummary(id, batch, !!batch?.rankOnly && !keepBody);
	const signal = batch?.signal;
	let row: ConversationSummary | undefined;
	try {
		const queue = new Map<string, QueuedMessage>();
		await scanConversation(read, entry => {
			replayQueueEntry(id, queue, entry);
			summary.observe(entry);
		}, { summary, signal, aliasesPresent });
		if (requireEmptyQueue && queue.size) throw new Error('有排队消息的对话不能归档。');
		if (summary.file) row = summary.finish(summary.file.mtimeMs, queue.values().next().value);
	} catch (error) {
		if (requireEmptyQueue || !(error instanceof ConversationRecordError)) throw error;
		const stat = await storageStat(last);
		if (!stat) {
			if (batch?.expected) throw new HistoryChanged(id);
			return;
		}
		// 首段损坏时回放可能尚未打开末段，仍要把末段身份计入旧记录保护。
		summary.version = paths.length === 1 ? fileVersion(stat) : fileVersion(await lstat(paths[0]!)) + fileVersion(stat);
		row = { id, title: '无法读取对话标题', updatedAt: stat.mtimeMs };
	}
	const expected = batch?.expected?.get(id)?.proof;
	if (expected && (!summary.version || !expected.version.startsWith(summary.version))) throw new HistoryChanged(id);
	if (row && keepBody) {
		// 分组仅读过首尾段。最终入选后还要收集中间段版本，不能在此产生操作凭据。
		batch?.bases?.set(row, { version: summary.version, title: row.title, workspacePath: row.workspacePath, endpointsOnly: true });
	} else if (row && !batch?.rankOnly) {
		if (batch?.capture) batch.capture.body = summary.version;
		// 中间段不必反序列化，但仍参与旧行操作前的版本判定。
		for (let i = 1; i < paths.length - 1; i++) {
			signal?.throwIfAborted();
			summary.version += fileVersion(await lstat(paths[i]!));
		}
		recordConversationVersion(row, summary.version);
		if (!aliasesPresent) batch?.bases?.set(row, { version: summary.version, title: row.title, workspacePath: row.workspacePath });
	}
	return row;
}

/** 会话头里除身份与时间之外的环境信息，由宿主注入；拿不到时按「未启用/未知」解释。 */
export type SessionEnvironment = Omit<SessionHeader, 'type' | 'conversationId' | 'createdAt'>;

/** 每个会话在当前笔记库的插件目录拥有独立的本地记录。 */
export function createConversationStore(directory: string, recordMigrationChange?: (id: string, body: string | null) => Promise<void | false>, cacheDirectory?: string, environment?: (id: string) => SessionEnvironment | Promise<SessionEnvironment>, perConversation = false): ConversationStore {
	const root = resolve(directory);
	const pointer = join(root, 'last-opened');
	function checkedDirectory(candidate: string) {
		const stat = lstatSync(candidate, { throwIfNoEntry: false });
		if (!stat) return;
		const uid = process.getuid?.();
		if (!stat.isDirectory() || !exactDirectory(candidate)
			|| (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o022) !== 0))) {
			throw new Error('对话记录的私有目录已变化。');
		}
		return stat;
	}
	function checkDirectories(paths: string[]) {
		let exists = true;
		for (const candidate of paths) if (!checkedDirectory(candidate)) exists = false;
		return exists;
	}
	function checkParents() {
		checkedDirectory(dirname(root));
		return checkedDirectory(root);
	}
	const directoryFor = (id: string, capture?: HistoryCapture) => {
		if (!perConversation) return root;
		const directory = conversationDirectory(root, id);
		checkParents();
		const stat = checkedDirectory(directory);
		if (capture && stat) capture.directory = fileVersion(stat);
		return directory;
	};
	const listDirectory = (directory: string) => readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
		if (isMissing(error)) return [];
		throw error;
	});
	const identifiers = async (onlyId?: string, listed?: Dirent[]) => {
		if (onlyId !== undefined && !idPattern.test(onlyId)) return new Set<string>();
		// 确认实际目录名与请求的编号逐字相同，单条读取不枚举整个根目录。
		if (perConversation && onlyId !== undefined) {
			const path = conversationDirectory(root, onlyId);
			try {
				await access(root, constants.R_OK);
				if (!(await lstat(path)).isDirectory() || basename(await realpath(path)) !== onlyId) return new Set<string>();
				return new Set([onlyId]);
			} catch (error) {
				if (isMissing(error)) return new Set<string>();
				throw error;
			}
		}
		const files = listed ?? await listDirectory(root);
		const ids = new Set<string>();
		for (const entry of files) {
			const name = entry.name;
			if (perConversation) {
				if (entry.isDirectory() && idPattern.test(name)) ids.add(name);
			} else if (entry.isFile()) {
				const id = primaryId(name) ?? (name.endsWith(goalSuffix) ? name.slice(0, -goalSuffix.length) : undefined);
				if (id && idPattern.test(id)) ids.add(id);
			}
		}
		return onlyId === undefined ? ids : new Set(ids.has(onlyId) ? [onlyId] : []);
	};
	async function ensureDirectory(id: string) {
		if (!perConversation) {
			await mkdir(root, { recursive: true, mode: 0o700 });
			return;
		}
		await ensurePrivateStoredDirectory(root, true);
		const directory = conversationDirectory(root, id);
		if (!checkDirectories([dirname(root), root, directory])) {
			await ordered(id, 'root', () => ensurePrivateStoredDirectory(directory));
		}
	}
	// 清理不能依赖列表可见性。逐个核实实际目录，包含未发出消息、子线程、诊断快照和后台任务。
	async function cacheReferences(deleting?: string) {
		const found = new Set<string>();
		const versions = new Map<string, string>();
		const inspect = (text: string) => {
			// 兼容 JSON 转义路径、Windows 反斜线和工具输出里紧跟路径的换行。
			const normalized = text.replaceAll('\\\\', '/').replace(/\\[nrtbf]/gu, ' ');
			for (const path of assetPaths(normalized)) found.add(path);
			if (text.includes('\\')) for (const path of assetPaths(text.replace(/\\+/gu, '/'))) found.add(path);
		};
		async function scan(directory: string, id: string, threads = false) {
			const stat = checkedDirectory(directory);
			if (!stat) throw new Error('清理期间会话目录已变化。');
			versions.set(directory, fileVersion(stat));
			const files = await readdir(directory, { withFileTypes: true });
			const groups = new Map<string, string[]>();
			for (const { name } of files) {
				const path = join(directory, name);
				if (!threads && name === 'subagents') {
					await scan(path, id, true);
					continue;
				}
				if (!threads && name === conversationDiagnosticName(id)) continue;
				const match = segmentPattern.exec(name);
				if (match) {
					const owner = match[1]!;
					const parts = groups.get(owner) ?? [];
					parts.push(name);
					groups.set(owner, parts);
				} else if (!/\.(?:json|md)$/u.test(name)) continue;
				const { file, stat } = await openRegularFile(path);
				try {
					versions.set(path, fileVersion(stat));
					if (match) {
						await scanBlocks(file, stat.size, () => {}, { archived: isArchive(path) ? path : undefined, inspect });
					} else {
						if (stat.size > SEGMENT_LIMIT) throw new Error('无法完整核对会话附件引用。');
						const text = await file.readFile('utf8');
						inspect(name.endsWith('.json') ? JSON.stringify(JSON.parse(text)) : text);
					}
				} finally { await file.close(); }
			}
			for (const [owner, names] of groups) {
				const parts = await segmentsFor(join(directory, owner + '.jsonl'), names);
				if (parts.length !== names.length) throw new Error('存在尚未核实的重复分段，保留附件。');
			}
		}
		const base = checkParents();
		if (!base) throw new Error('无法核对对话目录。');
		versions.set(root, fileVersion(base));
		for (const entry of await listDirectory(root)) {
			if (entry.isSymbolicLink() && idPattern.test(entry.name)) throw new Error('无法核对链接指向的会话。');
			if (entry.isDirectory() && idPattern.test(entry.name) && entry.name.toLowerCase() !== deleting?.toLowerCase()) {
				await scan(join(root, entry.name), entry.name);
			}
		}
		// 引用扫描有异步让出点。期间新增、替换或追加任何来源，都放弃本轮删除。
		function recheck() {
			for (const [path, version] of versions) {
				if (writeQueue.has(path.toLowerCase()) || fileVersion(lstatSync(path)) !== version) throw new Error('核对期间对话已变化，保留附件。');
			}
		}
		return { paths: found, recheck };
	}

	const sessionHeader = async (id: string, lineage?: { forkedFrom?: string; forkRoot?: string }): Promise<SessionHeader> => ({
		type: 'session', conversationId: id, createdAt: Date.now(), ...(lineage?.forkedFrom ? { forkedFrom: lineage.forkedFrom } : {}),
		...(lineage?.forkRoot ? { forkRoot: lineage.forkRoot } : {}), ...await environment?.(id),
	});
	const logPath = (id: string) => {
		checkId(id);
		return join(directoryFor(id), `${id}.jsonl`);
	};
	const workspacePath = (id: string) => join(directoryFor(id), `${id}.workspace.json`);
	async function readWorkspace(id: string, capture?: HistoryCapture, expected?: HistoryProof): Promise<WorkspaceRecord | undefined> {
		const path = workspacePath(id);
		if (!expected && !await storageStat(path)) return;
		const { file, stat } = await openStoredFile(path, true).catch(error => {
			if (expected && isMissing(error)) throw new HistoryChanged(id);
			throw error;
		});
		let record: WorkspaceRecord | null;
		try {
			if (expected && !(';' + expected.version).includes(';' + fileVersion(stat))) throw new HistoryChanged(id);
			if (stat.size > 128 * 1024) throw new InvalidSummaryMetadata('工作区记录超出大小限制。');
			record = JSON.parse(await file.readFile('utf8')) as WorkspaceRecord | null;
		} finally { await file.close(); }
		if (!record || !validWorkspace(record.workspace) || (record.locked !== undefined && record.locked !== true)) {
			throw new InvalidSummaryMetadata('工作区记录无效，请重新选择目录。');
		}
		if (capture) capture.workspace = fileVersion(stat);
		return record;
	}
	async function workspaceLocked(id: string, path: string, record?: WorkspaceRecord): Promise<boolean> {
		if (record?.locked || (await readGoal(id))?.goal) return true;
		let locked = false;
		await scanConversation(await segmentsFor(path), entry => {
			locked = entry.type === 'start' || entry.type === 'queue-add' || entry.type === 'subagent'
				|| entry.type === 'plan-enter' || entry.type === 'chat-tasks';
			return locked ? false : undefined;
		});
		return locked;
	}
	const threadDirectory = (id: string) => {
		checkId(id);
		const path = perConversation ? join(directoryFor(id), 'subagents') : join(root, 'subagents', id.toLowerCase());
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (perConversation && stat && (!stat.isDirectory() || realpathSync(path) !== path)) throw new Error('子助手记录的存储位置已变化。');
		return path;
	};
	const threadPath = (id: string, agentId: string) => {
		checkId(agentId);
		return join(threadDirectory(id), `${agentId.toLowerCase()}.jsonl`);
	};
	const threadEntries = (records: SavedSubagentEntry[]) =>
		records.map((record): Extract<ConversationEntry, { type: 'subagent' }> => ({ type: 'subagent', ...record }));

	async function readThread(path: string, agentId: string) {
		return (await readAllRecords(await segmentsFor(path))).flatMap((entry) => {
			if (entry.type === 'segment') return [];
			if (entry.type !== 'subagent' || entry.agentId !== agentId) throw new ConversationRecordError('子线程记录不属于该线程。');
			return [{ agentId, record: entry.record, threadAfter: entry.threadAfter }];
		});
	}

	const titlePath = (id: string) => join(directoryFor(id), `${id}.title`);
	const goalPath = (id: string) => join(directoryFor(id), `${id}${goalSuffix}`);
	const archiveName = (id: string) => `${id}.archived`;
	const archivePath = (id: string) => join(directoryFor(id), archiveName(id));
	const compactionPath = (id: string) => join(directoryFor(id), `${id}.compaction.json`);
	const planPath = (id: string, taskId: string) => {
		checkId(taskId);
		return join(directoryFor(id), conversationPlanFilename(id, taskId));
	};
	const isPlanFile = (id: string, name: string) => name.startsWith(conversationPlanPrefix(id)) && name.endsWith('.md');
	const progressPath = (id: string, taskId: string) => {
		checkId(id);
		checkId(taskId);
		return join(directoryFor(id), runProgressFilename(id, taskId));
	};
	const isProgressFile = (id: string, name: string) => name.startsWith(`${id}.`) && name.endsWith('.progress.json');
	async function readPlan(id: string, taskId: string): Promise<PlanDraft | undefined> {
		const opened = await openIfExists(planPath(id, taskId));
		if (!opened) return;
		try {
			if (opened.stat.size > planFileLimit) return { markdown: '', submitted: false };
			const raw = await opened.file.readFile('utf8');
			const submitted = raw.startsWith(planSubmittedMarker);
			const marker = submitted ? planSubmittedMarker : planDraftMarker;
			return { markdown: (raw.startsWith(marker) ? raw.slice(marker.length) : raw).trim(), submitted };
		} finally { await opened.file.close(); }
	}
	function writePlan(id: string, taskId: string, draft: PlanDraft) {
		return writeAtomically(planPath(id, taskId), (draft.submitted ? planSubmittedMarker : planDraftMarker) + draft.markdown + '\n');
	}
	async function latestRun(id: string, path: string) {
		const segments = await segmentsFor(path);
		if (!segments.length) return;
		const run = (await replayRecords(id, segments)).runs.at(-1);
		if (run?.request.intent === 'plan' && idPattern.test(run.state.taskId)) run.planDraft = await readPlan(id, run.state.taskId);
		return run;
	}
	async function readGoal(id: string, expected?: HistoryProof) {
		const opened = await openIfExists(goalPath(id));
		if (!opened) {
			if (expected) throw new HistoryChanged(id);
			return undefined;
		}
		const { file, stat } = opened;
		try {
			if (expected && !expected.version.endsWith(fileVersion(stat))) throw new HistoryChanged(id);
			if (stat.size > goalSizeLimit) throw new InvalidSummaryMetadata('目标记录过大。');
			const saved = JSON.parse(await file.readFile('utf8')) as { conversationId?: unknown; goal?: unknown } | null;
			const goal = saved?.goal === null ? null : parseChatGoal(saved?.goal);
			if (saved?.conversationId !== id || goal === undefined) throw new InvalidSummaryMetadata('目标记录格式无效。');
			return { goal, updatedAt: stat.mtimeMs, version: fileVersion(stat) };
		} finally {
			await file.close();
		}
	}
	async function requireConversation(id: string, path: string) {
		if (!(await segmentsFor(path)).length && !(await readGoal(id))?.goal) throw new MissingConversationError('对话不存在。');
	}
	async function readCompaction(id: string): Promise<HistorySummary | undefined> {
		try {
			const raw = await readSmallText(compactionPath(id), 30_000);
			if (!raw) return;
			const value = projectAssetPaths(JSON.parse(raw) as Partial<HistorySummary> | null, await loadAssetPaths(directoryFor(id)));
			if (value && typeof value.throughTaskId === 'string' && typeof value.text === 'string'
				&& value.throughTaskId && value.text.trim() && Buffer.byteLength(value.text) <= 4_096) {
				return { throughTaskId: value.throughTaskId, text: value.text };
			}
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
		}
		return undefined;
	}
	const shellJobsName = (id: string) => `${id}.shell-jobs.json`;
	const shellJobsPath = (id: string) => join(directoryFor(id), shellJobsName(id));
	async function readShellJobs(id: string) {
		const opened = await openIfExists(shellJobsPath(id));
		if (!opened) return [];
		try {
			if (opened.stat.size > SAVED_SHELL_JOBS_FILE_LIMIT) throw new Error('后台任务记录过大。');
			return projectAssetPaths(parseSavedShellJobs(await opened.file.readFile('utf8'), id), await loadAssetPaths(directoryFor(id)));
		} finally {
			await opened.file.close();
		}
	}
	function writeShellJobs(id: string, jobs: SavedShellJob[]) {
		return writeAtomically(shellJobsPath(id), JSON.stringify({ conversationId: id, jobs }));
	}
	const videoJobsPath = (id: string) => join(directoryFor(id), `${id}${VIDEO_JOBS_SUFFIX}`);
	async function readVideoJobs(id: string) {
		const opened = await openIfExists(videoJobsPath(id));
		if (!opened) return [];
		try {
			if (opened.stat.size > VIDEO_JOBS_LIMIT) throw new Error('本对话的视频任务记录超出容量限制。');
			return projectAssetPaths(parseVideoJobs(await opened.file.readFile('utf8'), id), await loadAssetPaths(directoryFor(id)));
		} finally { await opened.file.close(); }
	}
	function writeVideoJobs(id: string, jobs: SavedVideoJob[]) {
		const value = JSON.stringify({ conversationId: id, jobs });
		if (Buffer.byteLength(value) > VIDEO_JOBS_LIMIT) throw new Error('本对话的视频任务记录已达到容量限制。');
		return writeAtomically(videoJobsPath(id), value);
	}
	// 只在删除需要停止后台命令时保留。用原始字节加本次确实落盘的审计增量核对，
	// 单看修改时间会误拒自己的追加，单看长度则无法识别原有正文的等长替换。
	const stoppingLogs = new Map<string, { hash: Hash; commands?: readonly { taskId: string; callId?: string }[] }>();
	function stoppingAudit(entries: ConversationEntry[], commands?: readonly { taskId: string; callId?: string }[]) {
		return entries.every((entry, index) => {
			if (entry.type === 'file-summary') {
				// 汇总只能跟在本批已经核准的文件变更后面。
				const previous = entries[index - 1];
				return previous?.type === 'file-change' && previous.taskId === entry.taskId;
			}
			let callId: string | undefined;
			if (entry.type === 'file-change') callId = entry.receipt.callId;
			else if (entry.type === 'audit' && entry.audit.kind === 'command') callId = entry.audit.callId;
			else return false;
			return !commands || commands.some(source => source.taskId === entry.taskId && source.callId === callId);
		});
	}
	// 同一条记录在保存结果失败后可重试。只承认已通过正文校验的那次追加，不保存正文。
	const retryAfterStop = new WeakMap<ConversationSummary, ConversationSummary>();
	async function logHash(id: string, path: string) {
		const hash = createHash('sha256');
		const goal = await storageStat(goalPath(id));
		hash.update(goal ? 'goal:' + fileVersion(goal) : 'no-goal;');
		for (const segment of await segmentsFor(path)) {
			const { file } = await openRegularFile(segment);
			try {
				for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
			} finally { await file.close(); }
		}
		return hash;
	}

	// 新日志可由这次写入直接确定分组和时间。已有日志可能涉及队列消费、改写、
	// 跨段和目标回退，留一个待核对编号即可，不为每轮开始或完成重新回放正文。
	function newLogOrder(id: string, request?: TaskRequest) {
		const created: { stat?: Stats } = {};
		return {
			kind: 'create' as const,
			created,
			async rank() {
				const stat = created.stat;
				if (!stat) return;
				// 仅写入句柄能证明第一段。没有目录版本的提示必须在查询时核对布局，
				// 工作区覆盖、别名、追加和换段会使提示失效，不在新请求内重列或读回。
				const current = request?.workspace;
				return { id, updatedAt: stat.mtimeMs,
					proof: { parts: 1, flags: 0, version: fileVersion(stat), primary: true as const },
					workspacePath: request?.conversationKind !== 'dialog' && current?.mode === 'directory' ? current.path : undefined };
			},
		};
	}

	function write(id: string, update: (path: string) => Promise<ConversationEntry[]>) {
		const path = logPath(id);
		const key = path.toLowerCase();
		return enqueue(path, async () => {
			if (deletedLogs.has(key)) throw new MissingConversationError('对话已删除。');
			const entries = await update(path);
			if (!entries.length) return;
			let index = subagentIndexes.get(path);
			try {
				if (!index && entries.some((entry) => entry.type === 'subagent' || entry.type === 'subagent-report' || entry.type === 'auxiliary-usage'
					|| (entry.type === 'messages' && entry.messages.some(({ deliveryAgents, subagentActivity }) => deliveryAgents || subagentActivity)))) {
					index = await readSubagentIndex(await segmentsFor(path), id);
				}
				if (index) {
					for (const entry of entries) {
						if (entry.type === 'subagent' && !isSubagentEntry(entry)) throw new Error('子 Agent 记录格式无效。');
						if (entry.type === 'subagent-report' && !isSubagentReportEntry(entry)) throw new Error('后台结果回传的格式无效。');
						if (entry.type === 'messages') {
							const receipt = entry.messages.some(({ deliveryAgents }) => deliveryAgents);
							if ((receipt || entry.messages.some(({ subagentActivity }) => subagentActivity)) && !isMainEntry(entry)) {
								throw new Error(receipt ? '收件确认的格式无效。' : '协作记录的格式无效。');
							}
						}
						index.observe(entry);
					}
				}
				await ensureDirectory(id);
				const stopping = stoppingLogs.get(key);
				const audit = stopping && stoppingAudit(entries, stopping.commands) ? stopping.hash : undefined;
				const segments = await segmentsFor(path);
				const first = entries[0];
				const updateOrder = order && !segments.length && first?.type === 'start'
					&& !entries.some((entry, i) => i > 0 && (entry.type === 'start' || isQueueEntry(entry)))
					? newLogOrder(id, first.task.request) : 'defer';
				await ordered(id, updateOrder,
					() => appendRecords(path, entries, () => sessionHeader(id), segments, audit,
						updateOrder === 'defer' ? undefined : updateOrder.created));
				if (index) {
					subagentIndexes.delete(path);
					if (subagentIndexes.size >= 8) subagentIndexes.delete(subagentIndexes.keys().next().value!);
					subagentIndexes.set(path, index);
				}
			} catch (error) {
				// 批次校验或写入失败后，下次以实际落盘的内容重建索引。
				subagentIndexes.delete(path);
				throw error;
			}
		});
	}

	// 只保留最近使用的清单；普通追加只解析新记录，改写或换段会使索引失效。
	const boards = new Map<string, { board: ChatTaskBoard; segment: string; ino: number; dev: number; size: number; version: string; lines: number }>();
	async function readBoard(id: string, path: string) {
		const segments = await segmentsFor(path);
		const last = segments.at(-1);
		const opened = last && !isArchive(last) ? await openIfExists(last) : undefined;
		const cached = boards.get(path);
		// 末段仍是同一个明文文件且只增长时，才沿用上次的增量前缀。
		const prefix = opened && cached && cached.segment === last && opened.stat.ino === cached.ino && opened.stat.dev === cached.dev
			&& (opened.stat.size > cached.size || fileVersion(opened.stat) === cached.version)
			? cached : undefined;
		const board = prefix?.board ?? new ChatTaskBoard(id);
		const counter = { n: prefix?.lines ?? 0 };
		boards.delete(path);
		try {
			const visit = (entry: ConversationEntry) => board.observe(entry);
			if (prefix && opened) await scanBlocks(opened.file, opened.stat.size, visit, { position: prefix.size, counter });
			else await scanConversation(segments, visit, { counter });
			if (opened && last) {
				const { stat } = opened;
				const lastByte = Buffer.alloc(1);
				if (!stat.size || (await opened.file.read(lastByte, 0, 1, stat.size - 1)).bytesRead === 1 && lastByte[0] === 10) {
					if (boards.size >= 8) boards.delete(boards.keys().next().value!);
					boards.set(path, { board, segment: last, ino: stat.ino, dev: stat.dev, size: stat.size, version: fileVersion(stat), lines: counter.n });
				}
			}
			return board.copy();
		} finally { await opened?.file.close(); }
	}

	function changedTasks(path: string) {
		for (const refresh of taskSubscribers.get(path.toLowerCase()) ?? []) {
			try { refresh(); } catch { /* 单个界面的异常不影响已保存的记录和其他窗口。 */ }
		}
	}

	async function mutateTask(id: string, change: (board: ChatTaskBoard) => ReturnType<ChatTaskBoard['update']>) {
		let item: ChatTask | undefined;
		await write(id, async (path) => {
			const result = change(await readBoard(id, path));
			item = result.item;
			return [result.event];
		});
		changedTasks(logPath(id));
		return item!;
	}

	// 枚举一次就收集分段和伴随文件。分目录模式不跨会话持有 Dirent 数组。
	async function summarySource(id: string, listed?: Dirent[], capture?: HistoryCapture, checked?: string) {
		checkId(id);
		const directory = checked ?? directoryFor(id, capture);
		const files = listed ?? await listDirectory(directory);
		const segments = await segmentsFor(join(directory, id + '.jsonl'), files);
		let goal = false, workspace = false, archived = false, jobs = false, aliases = false;
		let titled = !perConversation;
		for (const file of files) {
			const name = file.name;
			if (/\.title$/iu.test(name)) titled = true;
			if (name.toLowerCase() === aliasFile) aliases = true;
			if (!file.isFile()) continue;
			if (name === id + goalSuffix) goal = true;
			else if (name === id + '.workspace.json') workspace = true;
			else if (name === archiveName(id)) archived = true;
			else if (name === shellJobsName(id)) jobs = true;
		}
		return { id, segments, goal, workspace, archived, jobs, aliases, titled };
	}
	type SummarySource = Awaited<ReturnType<typeof summarySource>>;

	function fileLayout(info: SummarySource) {
		const parts = info.segments.length;
		const first = info.segments[0], last = info.segments.at(-1);
		const flags = archiveFlag(first) | (parts > 1 ? archiveFlag(last) << 1 : 0)
			| (info.aliases ? 4 : 0) | (info.workspace ? 8 : 0) | (info.goal ? 16 : 0);
		// 旧分段可以有前导零，不能从段号推导出不同的文件名。
		const canonical = !last || parts === 1 || basename(last) === segmentName(info.id, parts) + archiveSuffix(flags >> 1);
		return { parts, flags, canonical };
	}

	function summarySegments(directory: string, id: string, { parts, flags }: HistoryProof) {
		if (!parts) return [];
		const first = join(directory, segmentName(id, 1) + archiveSuffix(flags));
		return parts === 1 ? [first] : [first, join(directory, segmentName(id, parts) + archiveSuffix(flags >> 1))];
	}

	function capturedProof(info: SummarySource, capture: HistoryCapture): HistoryProof | undefined {
		if (!capture.body || info.aliases || (info.workspace && !capture.workspace)) return;
		const { parts, flags, canonical } = fileLayout(info);
		return { directory: canonical ? capture.directory : undefined, parts, flags,
			version: capture.body + (capture.workspace ?? ''), primary: true };
	}

	// 续页只能复用当前存储在上页实际解码的正文。逐段核对身份、大小、mtime 和 ctime，
	// 标题、归档、目标和工作区等独立文件仍走本次读取，不用排序时间代替正文版本。
	const pageBases = new WeakMap<ConversationSummary, PageBase>();
	async function previousBody(info: SummarySource, batch: SummaryRead) {
		const previous = batch.previous?.get(info.id);
		const base = previous && pageBases.get(previous);
		if (!previous || !base || info.aliases || !info.segments.length) return;
		let version = '';
		const { segments } = info;
		for (let i = 0; i < segments.length; i++) {
			batch.signal?.throwIfAborted();
			const index = i === 0 ? 0 : i === 1 ? segments.length - 1 : i - 1;
			const stat = await storageStat(segments[index]!);
			if (!stat?.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) return;
			version += fileVersion(stat);
			if (i === Math.min(1, segments.length - 1)) {
				if (base.endpointsOnly && base.version !== version) return;
				const expected = batch.expected?.get(info.id)?.proof;
				if (expected && !expected.version.startsWith(version)) throw new HistoryChanged(info.id);
			}
		}
		if (!base.endpointsOnly && version !== base.version) return;
		const row = { ...previous, title: base.title, workspacePath: base.workspacePath };
		delete row.archived;
		delete row.unreadResult;
		recordConversationVersion(row, version);
		pageBases.set(row, base.endpointsOnly ? { ...base, version, endpointsOnly: false } : base);
		return row;
	}

	async function listSummary(id: string, source?: SummarySource, batch?: SummaryRead, loaded?: {
		path: string; summary: ReturnType<typeof createSummary>; first?: QueuedMessage;
	}, requireEmptyQueue = false): Promise<ConversationSummary | undefined> {
		const signal = batch?.signal;
		const info = source ?? await summarySource(id, undefined, batch?.capture);
		signal?.throwIfAborted();
		const { segments } = info;
		// 分页排过序后再打开时，目录仍须属于当前用户且实际位置未变。
		const expected = batch?.expected?.get(id)?.proof;
		if (expected?.directory) {
			const directory = conversationDirectory(root, id);
			const stat = await storageStat(directory);
			if (!stat?.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0))
				|| fileVersion(stat) !== expected.directory) throw new HistoryChanged(id);
		} else directoryFor(id);
		let summary: ConversationSummary | undefined;
		if (loaded) {
			const opened = loaded.summary.file;
			if (!opened || loaded.summary.aliased || segments.length !== 1 || segments[0] !== loaded.path || info.aliases) return;
			const current = await lstat(loaded.path);
			if (!current.isFile() || current.nlink !== opened.nlink || current.uid !== opened.uid
				|| current.mode !== opened.mode || fileVersion(current) !== fileVersion(opened)) return;
			summary = loaded.summary.finish(current.mtimeMs, loaded.first);
			if (summary) recordConversationVersion(summary, loaded.summary.version);
		} else {
			// 两段以内摘要已回放所有队列事件。更多分段仍要核对中间的入队和消费。
			if (requireEmptyQueue && segments.length > 2 && (await readQueued(segments, id)).size) {
				throw new Error('有排队消息的对话不能归档。');
			}
			if (!requireEmptyQueue && batch?.previous) summary = await previousBody(info, batch);
			summary ??= await conversationSummary(segments, id, info.aliases, batch, requireEmptyQueue && segments.length <= 2);
		}
		if (summary && info.goal) {
			const goal = !batch?.rankOnly && await storageStat(goalPath(id));
			if (goal) recordConversationVersion(summary, 'goal:' + fileVersion(goal));
		} else if (!summary && info.goal) {
			const saved = await readGoal(id, expected).catch(batch?.expected ? optionalMetadata : () => undefined);
			if (saved?.goal) {
				summary = { id, title: batch?.rankOnly ? '' : automaticTitle(saved.goal.objective), updatedAt: saved.updatedAt,
					workspacePath: saved.goal.workspace?.mode === 'directory' ? saved.goal.workspace.path : undefined };
				if (!batch?.rankOnly) {
					let version = 'goal:' + saved.version;
					for (const segment of segments) {
						signal?.throwIfAborted();
						version += fileVersion(await lstat(segment));
					}
					recordConversationVersion(summary, version);
				}
			}
		}
		if (!summary) return;
		if (!summary.kind && info.workspace) {
			const workspace = (await readWorkspace(id, batch?.capture, expected)
				.catch(batch?.expected ? optionalMetadata : () => undefined))?.workspace;
			if (workspace) summary.workspacePath = workspace.mode === 'directory' ? workspace.path : undefined;
		}
		if (!batch?.rankOnly && info.titled) {
			const title = await readSmallText(titlePath(id), titleLimit * 4);
			if (title && title.length <= titleLimit) summary.title = title;
		}
		if (info.archived) summary.archived = true;
		if (batch?.capture) batch.capture.proof = capturedProof(info, batch.capture);
		if (!batch?.rankOnly && info.jobs && await readShellJobs(id).then((jobs) => jobs.some((job) => job.unread)).catch(() => false)) {
			summary.unreadResult = true;
		}
		return summary;
	}

	async function checkExpected(id: string, expected: ConversationSummary, requireEmptyQueue = false, capture?: HistoryCapture) {
		const current = await listSummary(id, undefined, capture && { capture }, undefined, requireEmptyQueue);
		if (!current || !sameConversation(current, expected)) throw new Error('待操作的对话已变化，请刷新后重新核对。');
		return current;
	}

	// 排序取末段的修改时间，不能用目录时间代替。带目标回退的会话要先求实际摘要。
	async function summaryOrder(ids: Set<string>, batch: SummaryRead = {}) {
		const { signal } = batch;
		const sources: (SummarySource & { updatedAt: number; row?: ConversationSummary })[] = [];
		await readBatch(ids, async id => {
			const info = await summarySource(id);
			const last = info.segments.at(-1);
			if (info.goal) {
				const row = await listSummary(id, info, batch);
				if (row) sources.push({ ...info, updatedAt: row.updatedAt, row });
			} else if (last) {
				const stat = await storageStat(last);
				if (stat) sources.push({ ...info, updatedAt: stat.mtimeMs });
			}
		}, signal);
		return sources;
	}

	// 只有分目录存储使用分页索引。普通全量读取、迁移和破坏性操作继续以原始记录为准。
	async function historySummaries(expected: ReadonlyMap<string, HistoryRank>, signal: AbortSignal, previous?: ReadonlyMap<string, ConversationSummary>) {
		const rows = new Map<string, ConversationSummary>();
		const batch = { signal, bases: pageBases, previous, expected };
		await readBatch(expected.keys(), async id => {
			const row = await listSummary(id, undefined, batch);
			if (row) rows.set(id, row);
		}, signal);
		return rows;
	}
	// 停机期间不会收到文件通知。只在查询时核对影响分组、排序和可见性的原始文件。
	// 目录没变时直接定位首尾段，无须逐目录重列。标题和回执总由最终可见行本次读取。
	async function probeHistory(previous: ReadonlyMap<string, HistoryRank | undefined>, signal: AbortSignal, listed = false) {
		const updates = new Map<string, HistoryRank | undefined>();
		const uid = process.getuid?.();
		function regular(file: Stats | undefined | void): file is Stats {
			return !!file && file.isFile() && file.nlink === 1 && (uid === undefined || file.uid === uid);
		}
		checkDirectories([dirname(root), root]);
		await readBatch(previous, async ([id, saved]) => {
			const directory = conversationDirectory(root, id);
			// 批量核对期间也要让出渲染线程。保留与单条读取相同的目录身份和权限判断。
			const stat = await storageStat(directory);
			if (!stat || (stat.isFile() && !saved)) { updates.set(id, undefined); return; }
			const stamp = fileVersion(stat);
			const prior = saved?.proof;
			// 根路径已核实，编号只能是单个路径分量。实际枚举得到的名称或同一目录版本
			// 已确认拼写。仍用 lstat 排除链接、权限变化和目录替换。
			if (!stat.isDirectory() || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o022) !== 0))
				|| (!listed && prior?.directory !== stamp && await realpath(directory) !== directory && !exactDirectory(directory))) {
				throw new Error('对话记录的私有目录已变化。');
			}
			let first: string | undefined, last: string | undefined;
			let archived: boolean, parts: number, flags: number;
			let canonical = true;
			if (prior && prior.directory === stamp) {
				({ parts, flags } = prior);
				archived = !!saved?.archived;
				if (parts === 1 && (flags <= 1 || flags === firstBrotli)) {
					signal.throwIfAborted();
					const file = await storageStat(join(directory, id + '.jsonl' + archiveSuffix(flags)));
					if (!file) throw new HistoryChanged(id);
					const version = regular(file) ? fileVersion(file) : undefined;
					if (version === prior.version && (saved?.state === 'hidden' || saved?.updatedAt === file.mtimeMs)) return;
					updates.set(id, { id, archived: saved?.archived, state: 'bound',
						updatedAt: version ? file.mtimeMs : Number.MAX_VALUE,
						proof: version ? { directory: stamp, parts, flags, version } : undefined });
					return;
				}
				if (parts === 1) first = last = join(directory, id + '.jsonl' + archiveSuffix(flags));
				else if (parts) [first, last] = summarySegments(directory, id, prior);
			} else {
				const info = await summarySource(id, undefined, undefined, directory);
				first = info.segments[0];
				last = info.segments.at(-1);
				({ parts, flags, canonical } = fileLayout(info));
				archived = info.archived;
			}
			signal.throwIfAborted();
			let version = '';
			let reusable = true;
			async function versionOf(path: string, optional = false) {
				signal.throwIfAborted();
				const file = await storageStat(path);
				if (!file && !optional) throw new HistoryChanged(id);
				if (!regular(file)) {
					reusable = false;
					return;
				}
				version += fileVersion(file);
				return file.mtimeMs;
			}
			if (first && first !== last) await versionOf(first);
			const logTime = last ? await versionOf(last) : undefined;
			if (flags & 4) await versionOf(join(directory, aliasFile), true);
			if (flags & 8) await versionOf(join(directory, id + '.workspace.json'));
			// 日志能独立生成摘要且正文和分组来源都没变时，目标文件增删或改写不影响排序。
			// 日志发生变化时必须重新考虑目标回退，包括以前没有摘要的会话。
			const primary = !!(saved && !saved.state && saved.updatedAt === logTime && prior && (prior.primary || !(prior.flags & 16))
				&& parts > 0 && parts === prior.parts && (prior.flags & ~16) === (flags & ~16) && prior.version === version);
			const goalTime = (flags & 16) && !primary ? await versionOf(join(directory, id + goalSuffix)) : undefined;
			const proof: HistoryProof | undefined = reusable ? { directory: canonical ? stamp : undefined, parts, flags, version,
				...(primary && { primary: true as const }) } : undefined;
			const archive = archived ? true as const : undefined;
			const updatedAt = !reusable ? Number.MAX_VALUE : Math.max(logTime ?? -Infinity, goalTime ?? -Infinity);
			if (saved && prior && proof && (primary || (prior.parts === parts && prior.flags === flags && prior.version === version))
				&& (saved.state === 'hidden' || (saved.state === 'bound' ? saved.updatedAt === updatedAt
					: saved.updatedAt === logTime || saved.updatedAt === goalTime))) {
				if (prior.directory !== proof.directory || saved.archived !== archive || prior.flags !== flags) {
					updates.set(id, { ...saved, archived: archive, proof });
				}
				return;
			}
			// 无法确认文件身份时不能用旧时间排除它。交回原始读取器处理损坏、缺段和撤权。
			const hidden = updatedAt === -Infinity;
			updates.set(id, { id, updatedAt: hidden ? 0 : updatedAt, archived: archive, proof, state: hidden ? 'hidden' : 'bound' });
		}, signal);
		return updates;
	}

	// 投影不读取标题文件和回执，只有仍可能入选的记录才在同一遍回放中提取预览。
	async function projectHistory(candidates: ReadonlyMap<string, HistoryRank>, signal: AbortSignal, projection?: HistoryProjection) {
		const rows = new Map<string, HistoryRank>();
		const batch: SummaryRead = { signal, rankOnly: true, projection, expected: candidates, bases: pageBases };
		checkDirectories([dirname(root), root]);
		await readBatch(candidates, async ([id, candidate]) => {
			const proof = candidate.proof;
			// 此路径只投影分组。复用刚核对过的首尾段布局，避免重新枚举目录。
			// 真正交给界面或破坏性操作的摘要仍须重新收集完整分段和伴随文件。
			const info = proof?.directory ? {
				id, segments: summarySegments(conversationDirectory(root, id), id, proof),
				goal: !!(proof.flags & 16), workspace: !!(proof.flags & 8), aliases: !!(proof.flags & 4),
				archived: !!candidate.archived, jobs: false, titled: false,
			} : undefined;
			const row = await listSummary(id, info, batch);
			if (row) {
				rows.set(id, { id, updatedAt: row.updatedAt, archived: row.archived, workspacePath: row.workspacePath });
				if (pageBases.has(row)) projection?.offer(row);
			}
		}, signal);
		checkDirectories([dirname(root), root]);
		return rows;
	}
	const order = perConversation ? createHistoryOrder(root, {
		lock: enqueue,
		check(paths) {
			checkedDirectory(dirname(root));
			let last: Stats | undefined;
			for (const path of paths) last = checkedDirectory(path);
			return last && last.dev + '/' + last.ino;
		},
		ids: identifiers,
		probe: probeHistory,
		project: projectHistory,
		read: historySummaries,
	}) : undefined;
	function ordered<T>(id: string, mode: OrderUpdate, action: () => Promise<T>) {
		return order ? order.change(id, mode, action) : action();
	}

	const traceIndexPath = join(root, '.model-trace-index.json');
	let traceIndex = new Map<string, TraceIndexEntry>();
	let haveIndex = false;
	let needsSave = false;
	let loadIndex: Promise<void> | undefined;
	const loadTraceIndex = () => loadIndex ??= (async () => {
		if (!await storageStat(root)) return;
		if (perConversation) await ensurePrivateStoredDirectory(root);
		const saved = decodeTraceIndex(await readStoredJson(traceIndexPath).catch(() => undefined));
		if (saved) { traceIndex = saved; haveIndex = true; }
	})();
	const traceList = (index: Map<string, TraceIndexEntry>, unreadable = 0) => ({
		sessions: [...index.values()].map(row => row.session).filter(s => s.requests.length), unreadable,
	});
	async function saveTraceIndex(index: Map<string, TraceIndexEntry>) {
		if (perConversation) await ensurePrivateStoredDirectory(root);
		await ordered('', 'root', () => writeAtomically(traceIndexPath, JSON.stringify({ version: traceIndexVersion, sessions: [...index.values()] })));
		needsSave = false;
	}
	async function traceLogs(id: string, signal: AbortSignal) {
		signal.throwIfAborted();
		const paths = await segmentsFor(logPath(id));
		if (!paths.length) return [];
		const logs: { thread?: string; paths: string[] }[] = [{ paths }];
		for (const entry of await listDirectory(threadDirectory(id))) {
			const thread = entry.isFile() && primaryId(entry.name);
			if (!thread || !idPattern.test(thread) || logs.some(log => log.thread === thread)) continue;
			const paths = await segmentsFor(threadPath(id, thread));
			if (paths.length) logs.push({ thread, paths });
		}
		return logs.sort((a, b) => (a.thread ?? '').localeCompare(b.thread ?? ''));
	}
	async function traceFiles(id: string, signal: AbortSignal) {
		const logs = await traceLogs(id, signal);
		const paths = logs.flatMap(log => log.paths);
		const stamps = await Promise.all([...paths, titlePath(id)].map(async path => {
			const stat = await storageStat(path);
			return stat && [basename(path), stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
		}));
		return { logs, paths, revision: JSON.stringify([logs.map(log => [log.thread, log.paths.length]), stamps]) };
	}

	async function indexedTrace(id: string, signal: AbortSignal, cached?: TraceIndexEntry) {
		let files = await traceFiles(id, signal);
		for (let attempt = 0; attempt < 2; attempt++) {
			if (cached?.revision === files.revision) return { files, row: cached };
			const segments = new Map(files.paths.map((path, i) => [path, i]));
			const logs = files.logs.map(({ paths, thread }) => {
				let position: TracePosition;
				const scan = (visit: (entry: ConversationEntry) => void) => scanConversation(paths, visit, {
					onLine(path, start, bytes) { position = [segments.get(path)!, start, bytes]; },
				});
				return { thread, scan, position: () => position };
			});
			const { requests, title, createdAt, lastWarming } = await collectModelTrace(logs, signal, id);
			const renamed = await readSmallText(titlePath(id), titleLimit * 4).catch(() => undefined);
			const after = await traceFiles(id, signal);
			if (files.revision === after.revision) return { files, row: { revision: files.revision,
				session: { id, createdAt, title: renamed && renamed.length <= titleLimit ? renamed : title ?? '', requests,
					...(lastWarming && { lastWarming }) } } };
			files = after;
		}
		throw new Error('读取期间会话记录发生变化。');
	}

	const store: ConversationStore = {
		cacheDrafts: new Set(),
		modelTraces: {
			async list(signal, showCached) {
				await loadTraceIndex();
				signal.throwIfAborted();
				if (haveIndex) showCached?.(traceList(traceIndex));
				return enqueue(traceIndexPath, async () => {
					signal.throwIfAborted();
					const ids = await identifiers();
					const next = new Map<string, TraceIndexEntry>();
					let changed = needsSave || !haveIndex || ids.size !== traceIndex.size;
					let unreadable = 0;
					let lastPreview = 0;
					for (const id of ids) {
						try {
							const cached = traceIndex.get(id);
							const { row } = await indexedTrace(id, signal, cached);
							next.set(id, row);
							changed ||= cached !== row;
							if (!haveIndex && showCached && row.session.requests.length && Date.now() - lastPreview >= 200) {
								signal.throwIfAborted();
								showCached(traceList(next, unreadable));
								lastPreview = Date.now();
							}
						} catch {
							signal.throwIfAborted();
							unreadable++;
							changed ||= traceIndex.has(id);
						}
					}
					signal.throwIfAborted();
					if (changed && await storageStat(root)) {
						// A read-only vault can still use the in-memory index. Retry persistence on the next refresh.
						await saveTraceIndex(next).catch(() => { needsSave = true; });
						haveIndex = true;
					}
					traceIndex = next;
					return traceList(next, unreadable);
				});
			},
			async read(id, key, signal) {
				checkId(id);
				await loadTraceIndex();
				let cached = traceIndex.get(id);
				for (let attempt = 0; ; attempt++) {
					const { row, files } = await indexedTrace(id, signal, cached);
					const requests = key === undefined ? row.session.requests : row.session.requests.filter(r => r.key === key);
					if (!requests.length) return [];
					try {
						const details = await readTraceDetails(files.paths, requests, await loadAssetPaths(directoryFor(id)), signal);
						if ((await traceFiles(id, signal)).revision === row.revision) return details;
						throw new Error('读取期间会话记录发生变化。');
					} catch (error) {
						signal.throwIfAborted();
						if (attempt > 0) throw error;
						cached = undefined;
					}
				}
			},
		},
		getSummary: id => order ? order.readOne(id, capture => listSummary(id, undefined, { capture })) : listSummary(id),
		...(perConversation && {
			async mostRecent() {
				const ids = await identifiers();
				if (ids.size === 1) return listSummary(ids.values().next().value!);
				const sources = await summaryOrder(ids);
				// 只有真正能生成摘要的记录才能成为恢复目标。空队列等情况继续检查下一条。
				for (const source of sources.sort(byRecent)) {
					const row = source.row ?? await listSummary(source.id, source);
					if (row) return row;
				}
				return undefined;
			},
		}),
		subagentThreads: {
			async read(id, agentId, legacy = []) {
				const path = threadPath(id, agentId);
				const read = () => enqueue(path, async () => {
					const records = await readThread(path, agentId);
					if (records.length || !legacy.length || deletedLogs.has(logPath(id).toLowerCase())) return records;
					// 原日志作为兼容来源。用原子替换完成整份迁移后才读取新文件。
					await mkdir(dirname(path), { recursive: true, mode: 0o700 });
					await writeAtomically(path, serialize(threadEntries(legacy)));
					return readThread(path, agentId);
				});
				return legacy.length ? enqueue(logPath(id), read) : read();
			},
			async append(id, agentId, records) {
				if (!records.length) return;
				const parent = logPath(id);
				const path = threadPath(id, agentId);
				await enqueue(parent, () => enqueue(path, async () => {
					const parentSegments = await segmentsFor(parent);
					const last = parentSegments.at(-1);
					if (deletedLogs.has(parent.toLowerCase()) || !last) throw new MissingConversationError('父对话已删除。');
					const { seq } = await segmentTail(last);
					const entries = threadEntries(records.map((entry) => ({ ...entry, threadAfter: seq })));
					if (entries.some((entry) => entry.agentId !== agentId || !isSubagentEntry(entry))) {
						throw new ConversationRecordError('子线程记录格式无效。');
					}
					await mkdir(dirname(path), { recursive: true, mode: 0o700 });
					await appendRecords(path, entries, undefined, await segmentsFor(path));
				}));
			},
		},
		async readPlanDraft(id, taskId) {
			const path = logPath(id);
			return enqueue(path, () => readPlan(id, taskId));
		},
		async saveRunProgress(id, taskId, summary) {
			const path = logPath(id);
			const target = progressPath(id, taskId);
			await enqueue(path, async () => {
				await requireConversation(id, path);
				await writeAtomically(target, JSON.stringify(summary, null, 2) + '\n');
			});
		},
		async savePlanDraft(id, taskId, draft, expectedRevision) {
			const path = logPath(id);
			const markdown = draft.markdown.trim();
			if (!markdown || markdown.length > planSizeLimit) throw new Error('计划正文为空或过长。');
			if (draft.submitted && !parsePlanMarkdown(markdown)) throw new Error('计划需要一级标题及列有验收条件的章节。');
			return enqueue(path, async () => {
				const run = await latestRun(id, path);
				if (run?.state.taskId !== taskId || run.request.intent !== 'plan') throw new Error('计划已变化，请重新打开。');
				if (expectedRevision !== undefined) {
					const revision = run.finalized ? submittedPlan(run)?.revision : run.planDraft && planRevision(run.planDraft.markdown);
					if (revision !== expectedRevision) throw new Error('计划已变化，请重新核对后保存。');
				} else if (run.finalized) throw new Error('该计划任务已经结束。');
				const saved = { markdown, submitted: draft.submitted };
				await writePlan(id, taskId, saved);
				return saved;
			});
		},
		chatTasks: {
			async list(id) {
				const path = logPath(id);
				return enqueue(path, async () => (await readBoard(id, path)).batches);
			},
			async get(id, itemId) {
				const path = logPath(id);
				return enqueue(path, async () => (await readBoard(id, path)).get(itemId).item);
			},
			create: (id, actor, input) => mutateTask(id, (board) => board.create(actor, input)),
			update: (id, actor, input) => mutateTask(id, (board) => board.update(actor, input)),
			async release(id, runId) {
				let changed = false;
				await write(id, async (path) => {
					const events = (await readBoard(id, path)).release(runId);
					changed = events.length > 0;
					return events;
				});
				if (changed) changedTasks(logPath(id));
			},
			async approvePlan(id, planRunId) {
				await write(id, async (path) => (await readBoard(id, path)).approve(planRunId));
				changedTasks(logPath(id));
			},
			subscribe(id, listener) {
				const path = logPath(id).toLowerCase();
				let listeners = taskSubscribers.get(path);
				if (!listeners) { listeners = new Set(); taskSubscribers.set(path, listeners); }
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
					if (!listeners.size) taskSubscribers.delete(path);
				};
			},
		},
		mediaVideoHistory: {
			async list(id) {
				const key = logPath(id).toLowerCase();
				await writeQueue.get(key)?.catch(() => {});
				return deletedLogs.has(key) ? [] : readVideoJobs(id);
			},
			async save(id, job) {
				const path = logPath(id);
				if (!isSavedVideoJob(job)) throw new Error('视频任务记录格式无效。');
				await enqueue(path, async () => {
					if (deletedLogs.has(path.toLowerCase())) throw new MissingConversationError('对话已删除。');
					await requireConversation(id, path);
					const jobs = (await readVideoJobs(id)).filter(({ id }) => id !== job.id);
					await writeVideoJobs(id, [...jobs, job]);
				});
			},
			async conversationIds() {
				const ids = [];
				for (const id of await identifiers()) if (await fileExists(videoJobsPath(id))) ids.push(id);
				return ids;
			},
		},
		shellJobHistory: {
			async list(id) {
				const path = logPath(id);
				await writeQueue.get(path.toLowerCase())?.catch(() => {});
				if (deletedLogs.has(path.toLowerCase())) return [];
				return readShellJobs(id);
			},
			async save(id, job) {
				const path = logPath(id);
				if (!isSavedShellJob(job)) throw new Error('后台任务结果格式无效。');
				await enqueue(path, async () => {
					if (deletedLogs.has(path.toLowerCase())) throw new MissingConversationError('对话已删除。');
					const segments = await segmentsFor(path);
					if (!segments.length) throw new MissingConversationError('对话不存在。');
					let owner: string | undefined;
					await scanConversation(segments, entry => {
						if (entry.type !== 'start') return;
						owner = entry.task.request.conversationId;
						return false;
					});
					if (owner !== id) throw new Error('任务不属于此对话。');
					const jobs = (await readShellJobs(id)).filter((saved) => saved.id !== job.id);
					jobs.push(job);
					await writeShellJobs(id, jobs.slice(-SAVED_SHELL_JOB_LIMIT));
				});
			},
			async markRead(id, jobId) {
				const path = logPath(id);
				const key = jobId.toLowerCase();
				await enqueue(path, async () => {
					if (deletedLogs.has(path.toLowerCase())) return;
					if (!(await segmentsFor(path)).length) return;
					const jobs = await readShellJobs(id);
					const job = jobs.find((item) => item.id === key);
					if (!job?.unread) return;
					delete job.unread;
					await writeShellJobs(id, jobs);
				});
			},
		},
		historyPage: order?.page,
		observeHistory: order?.observe,
		reclaimHistoryPages: order?.reclaim,
		async list(onlyId, read) {
			const signal = read?.signal;
			signal?.throwIfAborted();
			const listed = perConversation ? undefined : await listDirectory(root);
			const ids = await identifiers(onlyId, listed);
			if (read?.onlyIds) for (const id of ids) if (!read.onlyIds.has(id)) ids.delete(id);
			signal?.throwIfAborted();
			const chats: ConversationSummary[] = [];
			const batch = { signal };
			// 旧布局共用目录。按精确编号分桶，避免每条记录重新遍历所有文件名。
			const grouped = listed && ids.size > 1 ? new Map<string, Dirent[]>() : undefined;
			let aliases = false;
			if (listed && grouped) for (const entry of listed) {
				if (entry.name.toLowerCase() === aliasFile) aliases = true;
				const id = entry.name.slice(0, entry.name.indexOf('.'));
				if (!ids.has(id)) continue;
				const group = grouped.get(id);
				if (group) group.push(entry);
				else grouped.set(id, [entry]);
			}
			const collect = async (id: string) => {
				const source = listed && await summarySource(id, grouped?.get(id) ?? listed);
				if (source && aliases) source.aliases = true;
				const summary = order && onlyId !== undefined
					? await order.readOne(id, capture => listSummary(id, source, { ...batch, capture }))
					: await listSummary(id, source, batch);
				if (summary) chats.push(summary);
			};
			if (ids.size === 1) await collect(ids.values().next().value!);
			else if (ids.size) await readBatch(ids, collect, signal);
			return chats.sort(byRecent);
		},
		async load(id, onSummary) {
			const path = logPath(id);
			await writeQueue.get(path.toLowerCase())?.catch(() => {});
			const segments = await segmentsFor(path);
			// 多段摘要只读首尾，不能直接沿用全量回放。单段在本次恢复期间共用解析，离开本次调用即释放。
			const summary = onSummary && segments.length === 1 ? createSummary(id) : undefined;
			let snapshot: ConversationSnapshot = { id, runs: [] };
			if (segments.length) {
				snapshot = await replayRecords(id, segments, summary);
				if (summary?.file && !summary.aliased && onSummary) {
					// 与其余恢复工作并行核对目录和文件身份。变更或无法确认时，交回独立读取路径。
					const loaded = { path: segments[0]!, summary, first: snapshot.queue?.[0] };
					onSummary(identifiers(id).then(ids => ids.has(id) ? listSummary(id, undefined, undefined, loaded) : undefined)
						.catch(() => undefined));
				}
				const latest = snapshot.runs.at(-1);
				if (latest?.request.intent === 'plan' && idPattern.test(latest.state.taskId)) {
					const draft = await readPlan(id, latest.state.taskId);
					if (draft) latest.planDraft = draft;
				}
				const compact = await readCompaction(id);
				if (!snapshot.manualCompaction && compact && snapshot.runs.some(({ state }) => state.taskId === compact.throughTaskId)) snapshot.manualCompaction = compact;
			}
			if (!snapshot.runs.length && !snapshot.queue?.length && (await readGoal(id).catch(() => undefined))?.goal) snapshot.hasGoal = true;
			return snapshot;
		},
		...(perConversation && {
			readDetail: (id: string, path: string, offset: number, limits: { entries: number; bytes: number }, signal: AbortSignal) =>
				readConversationDetail(directoryFor(id), path, offset, limits, signal),
		}),
		async loadGoal(id) {
			const path = logPath(id);
			return enqueue(path, async () => deletedLogs.has(path.toLowerCase()) ? null : (await readGoal(id))?.goal);
		},
		async saveGoal(id, goal) {
			const path = logPath(id);
			const valid = goal === null ? null : parseChatGoal(goal);
			if (valid === undefined) throw new Error('目标记录格式无效。');
			const data = JSON.stringify({ conversationId: id, goal: valid });
			if (Buffer.byteLength(data) > goalSizeLimit) throw new Error('目标记录过大。');
			await enqueue(path, async () => {
				if (deletedLogs.has(path.toLowerCase())) throw new MissingConversationError('对话已删除。');
				await ensureDirectory(id);
				await ordered(id, 'defer', () => writeAtomically(goalPath(id), data));
			});
		},
		cacheReferences: perConversation ? cacheReferences : undefined,
		async assetReferences(id) {
			const found = new Set<string>();
			const collect = async (path: string) => {
				await scanConversation(await segmentsFor(path), record => {
					for (const file of assetPaths(JSON.stringify(record).replaceAll('\\\\', '\\'))) found.add(file);
				}, { fullDiagnostics: true });
			};
			await collect(logPath(id));
			for (const { name } of await listDirectory(threadDirectory(id))) {
				const agent = primaryId(name);
				if (agent && idPattern.test(agent)) await collect(threadPath(id, agent));
			}
			for (const file of (await loadAssetPaths(directoryFor(id))).values()) found.add(file);
			return found;
		},
		async getQueued(id) {
			const path = logPath(id);
			await writeQueue.get(path.toLowerCase())?.catch(() => {});
			return [...(await readQueued(await segmentsFor(path), id)).values()];
		},
		async enqueue(id, message) {
			if (message.request.selection) throw new Error('选区问答已停用，请新建普通提问。');
			return write(id, async (path) => {
				if (await openIfExists(archivePath(id)).then(async (opened) => { await opened?.file.close(); return Boolean(opened); })) {
					throw new Error('请先恢复目标对话。');
				}
				const selected = (await readWorkspace(id))?.workspace;
				if (selected?.mode === 'directory') {
					if (message.request.workspace && message.request.workspace.version !== selected.version) {
						throw new Error('对话工作区已变化，请重新核对排队消息。');
					}
					message = { ...message, request: { ...message.request, workspace: selected } };
				}
				const entry = parseConversationEntry(JSON.stringify({ type: 'queue-add', message }), 1);
				const queue = await readQueued(await segmentsFor(path), id);
				const previous = queue.get(message.id);
				if (previous && JSON.stringify(previous) === JSON.stringify(message)) return [];
				replayQueueEntry(id, queue, entry);
				return [entry];
			});
		},
		async editQueued(id, messageId, instruction, skillMentions) {
			return write(id, async (path) => {
				const { request } = findQueued(await readQueued(await segmentsFor(path), id), messageId);
				if (request.refs.length || request.selection) throw new Error('包含非文本内容，暂不支持编辑。');
				if (!instruction.trim()) throw new Error('请输入任务。');
				return [{ type: 'queue-edit', messageId, instruction, ...(skillMentions && { skillMentions }) }];
			});
		},
		async deleteQueued(id, messageId) {
			return write(id, async (path) => {
				findQueued(await readQueued(await segmentsFor(path), id), messageId);
				return [{ type: 'queue-delete', messageId }];
			});
		},
		async rejectQueued(id, messageId, reason) {
			return write(id, async (path) => (await readQueued(await segmentsFor(path), id)).has(messageId)
				? [{ type: 'queue-reject', messageId, reason, discarded: true }] : []);
		},
		async consumeSideQueue(id, messageId, taskId, sideId) {
			return write(id, async (path) => {
				findQueued(await readQueued(await segmentsFor(path), id), messageId);
				return [{ type: 'audit', taskId,
					audit: { kind: 'side-queue', phase: 'consumed', messageId, sideId, at: Date.now() } }];
			});
		},
		async reorderQueued(id, messageIds) {
			return write(id, async (path) => {
				const queue = await readQueued(await segmentsFor(path), id);
				if (messageIds.length !== queue.size || new Set(messageIds).size !== messageIds.length
					|| messageIds.some((messageId) => !queue.has(messageId))) {
					throw new Error('排队消息顺序无效。');
				}
				const current = [...queue.keys()];
				if (messageIds.every((messageId, index) => messageId === current[index])) return [];
				return [{ type: 'queue-reorder', messageIds }];
			});
		},
		async fork(id, taskId, check, inherited) {
			const path = logPath(id);
			const branchId = randomUUID();
			return enqueue(path, async () => {
				if (!taskId) await requireConversation(id, path);
				const prefix = taskId ? await readThroughTask(await segmentsFor(path), id, taskId) : undefined;
				const entries = (prefix?.entries ?? []).filter(item => {
					const entry = item.type === 'subagent' && item.record.kind === 'run' ? item.record.entry : item;
					return entry.type !== 'context-delivery' || !entry.delivery.kind.startsWith('memory');
				});
				// A fork keeps the same addresses inside its own root but receives fresh thread identities.
				const ids = new Map(entries.flatMap((entry) => entry.type === 'subagent' && entry.record.kind === 'create' && entry.record.thread
					? [[entry.agentId, randomUUID()] as const] : []));
				const remap = (agentId: string) => ids.get(agentId) ?? agentId;
				const filters = new Map<string, ReturnType<typeof inheritedMemoryFilter>>();
				const remapRun = (entry: ConversationEntry) => {
					if (entry.type === 'start') {
						detachInheritedGrant(entry.task.request);
						entry.task.request.conversationId = branchId;
					}
					if (entry.type === 'messages') {
						const filter = filters.get(entry.taskId) ?? inheritedMemoryFilter();
						filters.set(entry.taskId, filter);
						entry.messages = entry.messages.flatMap(message => filter(message) ?? []);
					}
					if ((entry.type === 'step' || entry.type === 'messages') && entry.step?.call && /^(?:Memory|SearchMemory|WriteMemory)/u.test(entry.step.call.name)) {
						delete entry.step.call;
					}
					if (entry.type === 'messages') for (const message of entry.messages) {
						if (message.subagentActivity) message.subagentActivity.agentId = remap(message.subagentActivity.agentId);
						if (message.deliveryAgents) message.deliveryAgents = message.deliveryAgents.map(remap);
					}
				};
				const remapThread = (entry: SavedSubagentEntry) => {
					entry.agentId = remap(entry.agentId);
					const { record } = entry;
					if (record.kind === 'create') {
						record.agent.id = entry.agentId;
						if (record.history) record.history = inheritedMessages(record.history);
						if (record.agent.parentId) record.agent.parentId = remap(record.agent.parentId);
					} else if (record.kind === 'run') remapRun(record.entry);
					else if (record.kind === 'note' || record.kind === 'visibility') {
						const note = record.kind === 'note' ? record.note : record.notification;
						if (note) { note.from = remap(note.from); note.to = remap(note.to); }
					} else if (record.kind === 'request') record.request.agentId = entry.agentId;
					else if (record.kind === 'schedule') { detachInheritedGrant(record.task.request); record.task.request.conversationId = branchId; }
				};
				const parentHeader = entries[0]?.type === 'session' ? entries[0] : undefined;
				const forkRoot = parentHeader?.forkRoot ?? parentHeader?.forkedFrom ?? id;
				for (const entry of entries) {
					if (entry.type === 'session') {
						entry.conversationId = branchId;
						entry.forkedFrom = id;
						entry.forkRoot = forkRoot;
					} else if (entry.type === 'subagent') remapThread(entry);
					else remapRun(entry);
				}
				// 新文件必须自带会话头；旧对话分叉时就地补一条，并保留原始来源关联。
				if (entries[0]?.type !== 'session') entries.unshift(await sessionHeader(branchId, { forkedFrom: id, forkRoot }));
				let branch = await replayConversation(branchId, entries);
				await ensureDirectory(branchId);
				const copiedDrafts: string[] = [];
				const referenced = new Set(assetPaths(JSON.stringify(entries).replaceAll('\\\\', '\\')));
				const inheritedAssets = perConversation ? await loadAssetPaths(directoryFor(id)) : new Map<string, string>();
				// 整理摘要记在流水末尾，落在分叉边界之后：只带原对话仍生效的那一条，旧版文件仅供兼容读取。
				const compact = branch.runs.length
					? prefix?.manualCompaction ?? await readCompaction(id)
					: undefined;
				const carriedCompact = compact && !branch.manualCompaction && branch.runs.some(({ state }) => state.taskId === compact.throughTaskId)
					? compact : undefined;
				if (carriedCompact) for (const file of assetPaths(JSON.stringify(carriedCompact))) referenced.add(file);
				const primary = logPath(branchId);
				let body: string | undefined;
				try {
					for (const run of branch.runs) if (run.request.intent === 'plan' && idPattern.test(run.state.taskId)) {
						const draft = await readPlan(id, run.state.taskId);
						if (!draft) continue;
						await writePlan(branchId, run.state.taskId, draft);
						copiedDrafts.push(run.state.taskId);
						run.planDraft = draft;
					}
					const videoIds = new Set(branch.runs.flatMap(({ state }) => state.messages.map(({ generatedVideoJobId }) => generatedVideoJobId).filter(Boolean)));
					if (videoIds.size) {
						const jobs: SavedVideoJob[] = (await readVideoJobs(id)).filter((job) => videoIds.has(job.id)).map((job) =>
							job.state === 'ready' || job.state === 'failed' ? job : { id: job.id, state: 'paused', error: '请在原聊天查看生成进度。' });
						if (jobs.length) {
							for (const file of assetPaths(JSON.stringify(jobs))) referenced.add(file);
							await writeVideoJobs(branchId, jobs);
						}
					}
					const sequenceMap = entries.map(({ seq }) => seq ?? 0);
					const cutoff = sequenceMap[entries.findLastIndex(entry => entry.type !== 'truncate-from')] ?? 0;
					const originalIds = new Map<string, string>([...ids].map(([source, target]) => [target, source]));
					const copyThread = async (agentId: string) => {
						const source = originalIds.get(agentId) ?? agentId;
						const original = await readThread(threadPath(id, source), source);
						const prefix = original.filter(({ threadAfter }) => (threadAfter ?? 0) <= cutoff);
						for (const item of prefix) {
							const position = sequenceMap.findLastIndex((seq) => seq <= (item.threadAfter ?? 0));
							item.threadAfter = position + 1;
							remapThread(item);
						}
						if (!prefix.length) return;
						for (const file of assetPaths(JSON.stringify(prefix).replaceAll('\\\\', '\\'))) referenced.add(file);
						await mkdir(threadDirectory(branchId), { recursive: true, mode: 0o700 });
						await writeAtomically(threadPath(branchId, agentId), serialize(threadEntries(prefix)));
					};
					for (const { agentId, record } of branch.subagents ?? []) if (record.kind === 'create') await copyThread(agentId);
					await copyThread('root');
					if (perConversation) {
						const owned = [...referenced].filter((file) => file.startsWith(`.scribe-ai/conversations/${id}/`) || inheritedAssets.has(file));
						const aliases = await copyConversationAssets(dirname(dirname(root)), branchId, owned, inheritedAssets);
						await saveAssetPaths(directoryFor(branchId), aliases);
					}
					// 序号按写入位置重排，摘要必须在线程截断点算完之后再追加。
					if (carriedCompact) {
						entries.push({ type: 'audit', taskId: carriedCompact.throughTaskId, audit: { kind: 'manual-compaction-applied',
							at: Date.now(), throughTaskId: carriedCompact.throughTaskId, summary: carriedCompact.text, requestId: carriedCompact.requestId } });
						branch.manualCompaction = carriedCompact;
					}
					// 目录工作区必须随分叉一起可见，不能在继承失败时回退到笔记库。
					if (inherited) await writeAtomically(workspacePath(branchId), JSON.stringify(inherited), check);
					await ordered(branchId, 'defer', () => {
						body = serialize(entries);
						return writeAtomically(primary, body, check);
					});
					if (perConversation) branch = await replayRecords(branchId, await segmentsFor(primary));
					if (inherited) branch.workspace = inherited.workspace;
					for (const { state, runSummary } of branch.runs) if (runSummary && idPattern.test(state.taskId)) {
						await writeAtomically(progressPath(branchId, state.taskId), JSON.stringify(runSummary, null, 2) + '\n').catch(() => {});
					}
				} catch (error) {
					// 先单独撤下主记录。递归删除可能只完成一部分，不能让仍可打开的分叉失去工作区或附件。
					if (body) {
						let state = await publicationState(primary, body);
						if (state === 'present') {
							try { await unlinkIfExists(primary); state = 'absent'; }
							catch { state = await publicationState(primary, body); }
						}
						if (state !== 'absent') throw new ConversationPublicationError(branchId, state, error);
					}
					if (perConversation) {
						await rm(directoryFor(branchId), { recursive: true, force: true }).catch(() => {});
						throw error;
					}
					await rm(threadDirectory(branchId), { recursive: true, force: true }).catch(() => {});
					await unlinkIfExists(videoJobsPath(branchId)).catch(() => {});
					if (inherited) await unlinkIfExists(workspacePath(branchId)).catch(() => {});
					for (const taskId of copiedDrafts) await unlinkIfExists(planPath(branchId, taskId)).catch(() => {});
					throw error;
				}
				return branch;
			});
		},
		async replaceFrom(id, taskId, entries, messageId) {
			const path = logPath(id);
			if (entries[0]?.type !== 'start') throw new Error('改写对话缺少新的起始任务。');
			await enqueue(path, async () => {
				const marker: ConversationEntry = { type: 'truncate-from', taskId, ...(messageId && { messageId }) };
				// 先在内存里核对截断后的结果，通过了才追加。文件只追加，旧记录留在原处。
				const replay = createConversationReplay(id);
				await scanConversation(await segmentsFor(path), entry => { replay.observe(entry); });
				replay.observe(marker);
				for (const entry of entries) replay.observe(entry);
				const snapshot = replay.finish();
				await ordered(id, 'defer', async () => appendRecords(path, [marker, ...entries], undefined, await segmentsFor(path)));
				subagentIndexes.delete(path);
				// 旧版摘要文件不参与流水重放，改写时按同一规则失效，免得重开后又被采用。
				const legacy = await readCompaction(id);
				if (legacy && ((messageId !== undefined && legacy.throughTaskId === taskId)
					|| !snapshot.runs.some(({ state }) => state.taskId === legacy.throughTaskId))) await unlinkIfExists(compactionPath(id));
				const retained = new Set(snapshot.runs.flatMap(({ state }) =>
					[runProgressFilename(id, state.taskId), conversationPlanFilename(id, state.taskId)]));
				for (const name of await readdir(directoryFor(id))) if ((isProgressFile(id, name) || isPlanFile(id, name)) && !retained.has(name)) {
					await unlinkIfExists(join(directoryFor(id), name)).catch(() => {});
				}
			});
			changedTasks(path);
		},
		async workspaceRecord(id) {
			const path = logPath(id);
			await writeQueue.get(path.toLowerCase())?.catch(() => {});
			return readWorkspace(id);
		},
		async workspaceLocked(id) {
			const path = logPath(id);
			await writeQueue.get(path.toLowerCase())?.catch(() => {});
			return workspaceLocked(id, path, await readWorkspace(id));
		},
		async saveWorkspace(id, record, guarded, check) {
			const path = logPath(id);
			await enqueue(path, async () => {
				if (deletedLogs.has(path.toLowerCase())) throw new MissingConversationError('对话已删除。');
				const previous = await readWorkspace(id);
				const segments = await segmentsFor(path);
				const locked = await workspaceLocked(id, path, previous);
				const commit = await guarded(previous, locked);
				await ensureDirectory(id);
				const creation = order && !segments.length ? newLogOrder(id) : undefined;
				await ordered(id, creation ?? 'defer', async () => {
					if (!segments.length) await appendRecords(path, [], () => sessionHeader(id), [], undefined, creation?.created);
					const stored = { ...record, ...(locked && { locked: true }) };
					await writeAtomically(workspacePath(id), JSON.stringify(stored), check);
					try { commit(); }
					catch (error) {
						if (previous) await writeAtomically(workspacePath(id), JSON.stringify(previous));
						else await unlinkIfExists(workspacePath(id));
						throw error;
					}
				});
			});
		},
		async createEmpty(id, title, check, created) {
			const path = logPath(id);
			await enqueue(path, async () => {
				await ensureDirectory(id);
				if ((await segmentsFor(path)).length) throw new Error('对话记录已存在。');
				const creation = order && newLogOrder(id);
				await ordered(id, creation ?? 'defer', async () => {
					const body = serialize([await sessionHeader(id)]);
					check?.();
					const file = await open(path, appendFlags | constants.O_EXCL | noFollow, 0o600);
					let placeholder: Stats | undefined;
					try {
						try {
							// 独占打开只占位，真正写入会话头前还要核对目标和实时授权。
							placeholder = await regularFileStat(file);
							if (placeholder.size || !sameVersion(await lstat(path), placeholder)) throw new Error('对话文件已变化。');
							check?.();
							await appendSegmentBody(file, body, creation?.created);
						} finally {
							// 首次属性查询也可能失败。重查仅用于识别本次空占位，不能据此继续写入。
							placeholder ??= await regularFileStat(file).catch(() => undefined);
							await file.close();
						}
					} catch (error) {
						const latest = await storageStat(path).catch(() => undefined);
						if (placeholder && latest && !latest.size && sameVersion(latest, placeholder)) {
							await unlink(path).catch(() => {});
						}
						const state = await publicationState(path, body);
						if (state !== 'absent') throw new ConversationPublicationError(id, state, error);
						throw error;
					}
					created?.();
					if (title) await writeAtomically(titlePath(id), title, check, async () => {
						if (await storageStat(titlePath(id))) throw new Error('新对话已有标题，请先核对。');
					});
				});
			});
		},
		async rename(id, title, expected, check) {
			const path = logPath(id);
			const value = title.trim();
			if (!value || value.length > titleLimit) throw new Error('请输入 1 到 120 个字符的对话名称。');
			await enqueue(path, () => ordered(id, 'metadata', async () => {
				const file = titlePath(id);
				const previous = await storageStat(file);
				await writeAtomically(file, value, check, async () => {
					if (expected) await checkExpected(id, expected);
					else await requireConversation(id, path);
					const latest = await storageStat(file);
					if (previous ? !latest || !sameVersion(latest, previous) : latest) {
						throw new Error('待操作的对话已变化，请刷新后重新核对。');
					}
				});
			}));
		},
		async setArchived(id, archived, expected, check) {
			const path = logPath(id);
			await enqueue(path, async () => {
				let rank: HistoryRank | undefined;
				await ordered(id, expected ? { kind: 'archive', rank: async () => rank } : 'defer', async () => {
					if (expected) {
						const capture: HistoryCapture = {};
						const current = await checkExpected(id, expected, archived, capture);
						rank = { id, updatedAt: current.updatedAt, workspacePath: current.workspacePath,
							proof: capture.proof,
							...(archived && { archived: true as const }) };
					} else {
						await requireConversation(id, path);
						if (archived && (await readQueued(await segmentsFor(path), id)).size) throw new Error('有排队消息的对话不能归档。');
					}
					if (archived) await writeAtomically(archivePath(id), '1\n', check);
					else { check?.(); await unlinkIfExists(archivePath(id)); }
				});
			});
		},
		async saveManualCompaction(id, summary) {
			const path = logPath(id);
			if (!summary.text.trim() || Buffer.byteLength(summary.text) > 4_096) throw new Error('整理后的摘要格式无效。');
			await enqueue(path, async () => {
				const { entries } = await readThroughTask(await segmentsFor(path), id, summary.throughTaskId);
				const snapshot = await replayConversation(id, entries);
				if (!snapshot.runs.some(({ state }) => state.taskId === summary.throughTaskId)) {
					throw new Error('对话已变化，请重新整理。');
				}
				await ordered(id, 'defer', async () => appendRecords(path, [{ type: 'audit', taskId: summary.throughTaskId, audit: { kind: 'manual-compaction-applied',
					at: Date.now(), throughTaskId: summary.throughTaskId, summary: summary.text, requestId: summary.requestId } }], undefined, await segmentsFor(path)));
			});
		},
		async prepareDeletion(id, expected, stop, commands) {
			const path = logPath(id);
			const key = path.toLowerCase();
			const before = retryAfterStop.get(expected) ?? expected;
			const proof = await enqueue(path, async () => {
				await checkExpected(id, before);
				const hash = await logHash(id, path);
				await checkExpected(id, before);
				stoppingLogs.set(key, { hash, commands });
				return hash;
			});
			try {
				// 停止时必须让出同一条写队列，命令才有机会保存审计及输出。
				let failure: { error: unknown } | undefined;
				try { await stop(); }
				catch (error) { failure = { error }; }
				const verified = await enqueue(path, async () => {
					const current = await listSummary(id);
					if (!current || current.title !== expected.title || current.kind !== expected.kind
						|| current.archived !== expected.archived || current.workspacePath !== expected.workspacePath
						|| current.status !== expected.status || current.latestReply !== expected.latestReply
						|| !(await logHash(id, path)).digest().equals(proof.digest())) {
						throw new Error('停止后台任务期间对话已变化，请重新核对。');
					}
					return current;
				});
				if (failure) {
					retryAfterStop.set(expected, verified);
					throw failure.error;
				}
				retryAfterStop.delete(expected);
				return verified;
			} finally { stoppingLogs.delete(key); }
		},
		async delete(id, expected, signal, check, removed) {
			const path = logPath(id);
			const referenced = !perConversation && cacheDirectory ? await savedImagePaths(store, id).catch(() => new Set<string>()) : new Set<string>();
			if (!perConversation) for (const image of draftImagePaths(store, id)) referenced.add(image);
			await enqueue(path, () => enqueue(pointer, () => ordered(id, 'remove', async () => {
				const selected = await readPointer(pointer);
				if (perConversation && await storageStat(directoryFor(id))) await ensurePrivateStoredDirectory(directoryFor(id));
				if (expected) await checkExpected(id, expected);
				signal?.throwIfAborted();
				check?.();
				if (recordMigrationChange) {
					const tracked = await recordMigrationChange(id, null);
					if (expected && tracked !== false) await checkExpected(id, expected);
				}
				signal?.throwIfAborted();
				if (recordMigrationChange) check?.();
				// 删除会话时一并释放正文切片，包括这段对话的子线程和旧分段。
				writers.clear();
				if (perConversation) {
					await rm(directoryFor(id), { recursive: true, force: true });
					deletedLogs.add(path.toLowerCase());
					removed?.();
				} else {
					await unlinkIfExists(shellJobsPath(id));
					await unlinkIfExists(videoJobsPath(id));
					await unlinkIfExists(goalPath(id));
					await unlinkIfExists(titlePath(id));
					await unlinkIfExists(archivePath(id));
					await unlinkIfExists(compactionPath(id));
					const files = await readdir(root).catch((error: unknown) => {
						if (isMissing(error)) return [];
						throw error;
					});
					for (const file of files.filter((name) => isProgressFile(id, name) || isPlanFile(id, name))) await unlinkIfExists(join(root, file));
					for (const segment of await segmentsFor(path)) await unlinkIfExists(segment);
					// 阻止已经排队的旧写入在删除后重新建立记录。
					deletedLogs.add(path.toLowerCase());
					removed?.();
					await rm(threadDirectory(id), { recursive: true, force: true });
				}
				boards.delete(path);
				subagentIndexes.delete(path);
				if (selected?.toLowerCase() === id.toLowerCase()) await unlinkIfExists(pointer);
			})));
			await enqueue(traceIndexPath, async () => {
				await loadTraceIndex();
				if (traceIndex.delete(id)) await saveTraceIndex(traceIndex);
			});
			changedTasks(path);
			if (!perConversation && cacheDirectory) await removeConversationSpills(cacheDirectory, id, referenced, () => retainedImagePaths(store, id));
		},
		async archiveInactive(idleDays, now = Date.now(), cleanDiagnostics, isCurrent = () => true) {
			if ((!(idleDays > 0) && !cleanDiagnostics) || !isCurrent()) return;
			const cutoff = now - idleDays * MS_PER_DAY;
			let failure: { error: unknown } | undefined;
			// 与子线程续写使用相同的父会话、子线程锁顺序。子线程也可能在主对话停止后继续生成。
			async function archiveThreads(id: string, checkParent: () => void) {
				const directory = threadDirectory(id);
				const before = checkedDirectory(directory);
				if (!before) return;
				const check = () => {
					checkParent();
					const current = checkedDirectory(directory);
					if (!current || before.dev !== current.dev || before.ino !== current.ino) throw new Error('子线程归档目录已变化。');
				};
				const threads = new Set<string>();
				for (const file of await listDirectory(directory)) {
					const agent = file.isFile() && primaryId(file.name);
					if (agent && idPattern.test(agent)) threads.add(agent);
				}
				for (const agent of threads) {
					const path = threadPath(id, agent);
					await enqueue(path, async () => {
						check();
						const segments = await segmentsFor(path);
						const last = segments.at(-1);
						if (!last || segments.every(segment => segment.endsWith('.br'))) return;
						const stat = await storageStat(last);
						if (!stat || stat.mtimeMs > cutoff) return;
						for (const segment of segments) {
							if (segment.endsWith('.br')) continue;
							if (await archiveSegment(segment, check, segment === last ? stat : undefined)) writers.delete(segment);
						}
					});
				}
			}
			async function maintain(id: string, directory: string, path: string) {
				if (!isCurrent() || deletedLogs.has(path.toLowerCase())) return;
				// 只向读取开始前已经打开、读取完成时仍在核对的同一次查询移交结果。
				// 未查询历史时不建立监听，不格式化版本，不计算摘要，不保留清理进度。
				const samples = order?.sampling;
				let before: Stats | undefined;
				if (perConversation) {
					if (!checkParents()) return;
					before = checkedDirectory(directory);
					if (!before) return;
				}
				const files = await readdir(directory).catch((error: unknown) => {
					if (isMissing(error)) return [];
					throw error;
				});
				if (!isCurrent()) return;
				const cleaned = perConversation && cleanDiagnostics && files.some(name => /^\.?diagnostics\.jsonl$/iu.test(name))
					&& cleanDiagnostics(id);
				if (!(idleDays > 0)) return;
				const segments = await segmentsFor(path, files);
				const last = segments.at(-1);
				if (!last) return;
				const stat = await storageStat(last);
				if (!stat || !isCurrent()) return;
				const checkCurrent = () => {
					if (!isCurrent()) throw new Error('对话归档已取消。');
					if (!before) return;
					const current = checkParents() && checkedDirectory(directory);
					if (!current || current.dev !== before.dev || current.ino !== before.ino) throw new Error('归档目录已变化。');
				};
				if (perConversation && stat.mtimeMs <= cutoff && files.some(name => name === 'subagents')) {
					try { await archiveThreads(id, checkCurrent); }
					catch (error) { failure ??= { error }; }
				}
				// 要被压缩、目录发生变动或缺少独立文件凭据的会话留给查询自行核对。
				if (stat.mtimeMs > cutoff || segments.every(segment => segment.endsWith('.br'))) {
					if (!cleaned && samples && !samples.full && order?.sampling === samples && before && segments.length === 1 && stat.isFile()
						&& stat.nlink === 1 && (!process.getuid || stat.uid === process.getuid())) {
						// 列目录时可能已经看到读取目录版本之后新增的分组来源，不能沿用旧的单段判断。
						const archive = archiveName(id);
						const workspace = id + '.workspace.json';
						const goal = id + goalSuffix;
						let archived = false;
						for (const name of files) {
							if (name === workspace || name === goal || name.toLowerCase() === aliasFile) return;
							if (name === archive) archived = true;
						}
						samples.add(id, { directory: fileVersion(before), archiveFlag: archiveFlag(last),
							archived, version: fileVersion(stat), updatedAt: stat.mtimeMs });
					}
					return;
				}
				let updatedAt: number | undefined = stat.mtimeMs;
				let installedVersion: string | undefined;
				await ordered(id, {
					kind: 'compress',
					async rank() {
						// 目标可能独立决定排序时间，不能用日志时间覆盖它。
						if (updatedAt === undefined || await storageStat(goalPath(id))) return;
						return { id, before: stat.mtimeMs, updatedAt, original: fileVersion(stat), installed: installedVersion };
					},
				}, async () => {
					for (const segment of segments) {
						if (segment.endsWith('.br')) continue;
						const archived = await archiveSegment(segment, checkCurrent, segment === last ? stat : undefined);
						if (!archived) { updatedAt = undefined; continue; }
						const { original, installed } = archived;
						writers.delete(segment);
						if (segment === last) updatedAt = fileVersion(stat) === fileVersion(original) ? installed.mtimeMs : undefined;
						if (segments.length === 1) installedVersion = fileVersion(installed);
					}
				});
			}
			for (const id of await identifiers()) {
				if (!isCurrent()) return;
				const directory = perConversation ? conversationDirectory(root, id) : root;
				const path = join(directory, id + '.jsonl');
				try { await enqueue(path, () => maintain(id, directory, path)); }
				catch (error) {
					// 损坏记录只影响自身。其余目录仍执行各自的权限和文件校验。
					failure ??= { error };
				}
			}
			if (failure) throw failure.error;
		},
		async lastOpened() {
			await writeQueue.get(pointer.toLowerCase())?.catch(() => {});
			return readPointer(pointer);
		},
		async setLastOpened(id) {
			const path = logPath(id);
			await enqueue(pointer, async () => {
				if (deletedLogs.has(path.toLowerCase())) throw new MissingConversationError('对话已删除。');
				await mkdir(root, { recursive: true, mode: 0o700 });
				if (perConversation && await readPointer(pointer) === id) return;
				await ordered('', 'root', () => writeAtomically(pointer, `${id}\n`));
			});
		},
		async append(id, entries, consumption) {
			if (!entries.length) {
				checkId(id);
				return;
			}
			if (entries.some((entry) => entry.type === 'start' && entry.task.request.conversationId !== id)) {
				throw new Error('任务不属于此对话。');
			}
			await write(id, async (path) => {
				const start = entries[0];
				if (start?.type === 'start' && start.task.request.approvedPlanTaskId) {
					const run = await latestRun(id, path);
					if (!matchesApprovedPlan(submittedPlan(run), start.task.request, Boolean(run?.planDraft))) {
						throw new Error('计划已变化，请重新核对并确认。');
					}
				}
				return consumption?.messages.length ? consumeQueued(entries, await readQueued(await segmentsFor(path), id), consumption) : entries;
			});
		},
	};
	return store;
}

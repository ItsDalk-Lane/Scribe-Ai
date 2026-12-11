import { conversationPreview, latestConversationReply } from '../conversationReply';
import { conversationDirectory, conversationIdPattern as idPattern, runProgressFilename } from './paths';
import { assetPaths, copyConversationAssets, loadAssetPaths, projectAssetPaths, saveAssetPaths } from './conversationAssets';
import { ensurePrivateStoredDirectory, openStoredFile, readStoredJson, storageStat } from './jsonFile';
import { readConversationDetail } from './conversationDetails';
import { validWorkspace, type WorkspaceRecord } from '../workspace';
import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, unlink } from 'node:fs/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { parseChatGoal } from '../../interaction/chatGoal';
import { matchesApprovedPlan, parsePlanMarkdown, planRevision, submittedPlan } from '../../interaction/chatPlan';
import type { PlanDraft } from '../../interaction/chatPlan';
import { SAVED_SHELL_JOB_LIMIT } from '../../tools/external/shellJobs';
import type { SavedShellJob } from '../../tools/external/shellJobs';
import { MissingConversationError } from '../../types';
import type { ConversationEntry, ConversationSnapshot, ConversationStore, ConversationSummary, HistorySummary, QueuedMessage, SavedSubagentEntry, SessionHeader } from '../../types';
import {
	ConversationRecordError, isMainEntry, isQueueEntry, isSavedShellJob, isSkippableRecord, isSkippableType, isSubagentEntry, isSubagentReportEntry,
	parseConversationEntry, parseSavedShellJobs, RECORD_VERSION,
	replayConversation, replayQueueEntry, SAVED_SHELL_JOBS_FILE_LIMIT, visibilityOf,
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
/** 单段上限；超过就滚到下一段，读取跨段合并。 */
const SEGMENT_LIMIT = 32 * 1024 * 1024;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const segmentPattern = /^(.+?)(?:\.seg(\d+))?\.jsonl(\.gz)?$/u;

/** 第一段沿用原名，后续段加 .segN；归档段再加 .gz。 */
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
async function segmentsFor(path: string): Promise<string[]> {
	const directory = dirname(path);
	const id = basename(path).slice(0, -6);
	const files = await readdir(directory).catch((error: unknown) => {
		if (isMissing(error)) return [];
		throw error;
	});
	const indexed = new Map<number, string>();
	for (const file of files) {
		const match = segmentPattern.exec(file);
		if (!match || match[1] !== id) continue;
		const index = match[2] ? Number(match[2]) : 1;
		if (!Number.isSafeInteger(index) || index < 1 || (index === 1 && match[2])) throw new ConversationRecordError('对话分段编号无效。');
		if (!indexed.has(index) || !file.endsWith('.gz')) indexed.set(index, file);
	}
	const paths = [];
	for (let index = 1; index <= indexed.size; index++) {
		const file = indexed.get(index);
		if (!file) throw new ConversationRecordError('对话记录缺少分段。');
		paths.push(join(directory, file));
	}
	return paths;
}

function checkId(id: string): void {
	if (!idPattern.test(id)) throw new Error('对话编号无效。');
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'ENOENT';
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

async function openRegularFile(path: string, flags = constants.O_RDONLY) {
	const file = await open(path, flags | noFollow | (constants.O_NONBLOCK ?? 0), 0o600);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) throw new Error('对话记录的存储位置无效。');
		return { file, stat };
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

async function writeAtomically(path: string, value: string): Promise<void> {
	const temporary = `${path}-${randomUUID()}.tmp`;
	const file = await open(temporary, 'wx', 0o600);
	try {
		try {
			await file.writeFile(value, 'utf8');
			await file.sync();
		} finally {
			await file.close();
		}
		await rename(temporary, path);
	} catch (error) {
		await unlink(temporary).catch(() => {});
		throw error;
	}
}

/** 只回放以换行结尾的记录，未写完的末行留待下次追加时清理。 */
async function* readRecords(file: FileHandle, size: number, position = 0, counter = { n: 0 },
	onLine?: (offset: number, bytes: number) => void) {
	const buffer = Buffer.allocUnsafe(65_536);
	const decoder = new StringDecoder('utf8');
	let lineStart = position;
	// 超长行分片存放，遇到换行才拼接；逐块字符串累加会退化成平方级拷贝。
	let parts: string[] = [];
	while (position < size) {
		const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - position), position);
		if (!bytesRead) return;
		position += bytesRead;
		const text = decoder.write(buffer.subarray(0, bytesRead));
		let from = 0;
		let byteFrom = 0;
		for (;;) {
			const newline = text.indexOf('\n', from);
			if (newline === -1) {
				if (from < text.length) parts.push(text.slice(from));
				break;
			}
			parts.push(text.slice(from, newline));
			const line = parts.length === 1 ? parts[0]! : parts.join('');
			parts = [];
			from = newline + 1;
			const number = ++counter.n;
			if (onLine) {
				byteFrom = buffer.indexOf(10, byteFrom) + 1;
				const end = position - bytesRead + byteFrom;
				onLine(lineStart, end - lineStart);
				lineStart = end;
			}
			// 本版本不认识且声明可安全跳过的记录不影响其余内容恢复。
			if (!isSkippableRecord(line)) yield parseConversationEntry(line, number);
		}
	}
}

/** 跨段按序产出记录。归档段解压后同样逐条校验，末行未写完的同样不回放。 */
async function* conversationRecords(paths: string[], counter = { n: 0 },
	onLine?: (path: string, offset: number, bytes: number) => void): AsyncGenerator<ConversationEntry> {
	if (!paths.length) return;
	const directory = dirname(paths[0]!);
	const privateDirectory = basename(directory) === 'subagents' ? dirname(directory) : directory;
	const aliases = await loadAssetPaths(privateDirectory);
	for (const path of paths) {
		if (path.endsWith('.gz')) {
			const { file } = await openRegularFile(path);
			try {
				// shortcut: 归档段整段解压，常规换段阈值是 32 MiB，单条大记录可能占用更大的段。
				const data = gunzipSync(await file.readFile());
				let offset = 0;
				for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, offset)) {
					const line = data.toString('utf8', offset, end);
					onLine?.(path, offset, end + 1 - offset);
					offset = end + 1;
					const number = ++counter.n;
					if (!isSkippableRecord(line)) yield projectAssetPaths(parseConversationEntry(line, number), aliases);
				}
			} finally { await file.close(); }
			continue;
		}
		const opened = await openIfExists(path);
		if (!opened) continue;
		try {
			for await (const entry of readRecords(opened.file, opened.stat.size, 0, counter, onLine && ((offset, bytes) => onLine(path, offset, bytes)))) yield projectAssetPaths(entry, aliases);
		} finally { await opened.file.close(); }
	}
}

/** 上一段末尾的序号与体积，决定新段从哪里接上、以及要不要换段。 */
async function segmentTail(path: string): Promise<{ seq: number; size: number }> {
	if (path.endsWith('.gz')) {
		const { file, stat } = await openRegularFile(path);
		try {
			const lines = gunzipSync(await file.readFile()).toString('utf8').trimEnd().split('\n');
			const match = /^\{"seq":(\d+)/u.exec(lines.at(-1) ?? '');
			return { seq: match ? Number(match[1]) : lines.length, size: stat.size };
		} finally { await file.close(); }
	}
	const opened = await openIfExists(path);
	if (!opened) return { seq: 0, size: 0 };
	try {
		return { seq: await nextSeq(opened.file, opened.stat.size) - 1, size: opened.stat.size };
	} finally { await opened.file.close(); }
}

export async function verifyConversationBody(path: string, id: string): Promise<void> {
	if (path.endsWith('.gz')) {
		await replayConversation(id, conversationRecords([path]));
		return;
	}
	const { file, stat } = await openRegularFile(path);
	try {
		if (stat.size) {
			const last = Buffer.alloc(1);
			if ((await file.read(last, 0, 1, stat.size - 1)).bytesRead !== 1 || last[0] !== 10) throw new Error('迁移后的对话末行不完整。');
		}
		await replayConversation(id, readRecords(file, stat.size));
	} finally { await file.close(); }
}

async function readAllRecords(paths: string[]): Promise<ConversationEntry[]> {
	const entries: ConversationEntry[] = [];
	for await (const entry of conversationRecords(paths)) entries.push(entry);
	return entries;
}

async function readThroughTask(paths: string[], id: string, taskId: string, inclusive: boolean): Promise<ConversationEntry[]> {
	const entries = await readAllRecords(paths);
	let found = -1;
	entries.forEach((entry, index) => {
		if (entry.type !== 'start') return;
		if (entry.task.request.conversationId !== id) throw new Error('任务不属于此对话。');
		// 改写只追加截断，同一任务可能留下已被丢弃的旧起点；以最后一次为准。
		if (entry.task.id === taskId) found = index;
	});
	if (found === -1) throw new Error('对话中找不到这条消息。');
	// inclusive 要带上该任务的正文，直到下一个主任务开始为止。
	let end = found;
	if (inclusive) {
		end = entries.length;
		for (let index = found + 1; index < entries.length; index++) if (entries[index]!.type === 'start') { end = index; break; }
	}
	const live = await replayConversation(id, entries);
	if (!live.runs.some(({ state }) => state.taskId === taskId)) throw new Error('对话中找不到这条消息。');
	const prefix = entries.slice(0, end);
	if (inclusive) {
		for (const entry of entries.slice(end)) {
			if (entry.type === 'truncate-from' && entry.taskId === taskId && entry.messageId !== undefined) prefix.push(entry);
		}
	}
	return prefix.flatMap((entry) => {
		if (isQueueEntry(entry)) return [];
		if (entry.type === 'start' || entry.type === 'messages') {
			delete entry.consumedQueueIds;
			delete entry.consumedAt;
			delete entry.consumedVia;
		}
		return [entry];
	});
}

const envelopeKeys = ['seq', 'at', 'rv', 'vis', 'sk'] as const;

/** 信封写在行首，续写时只读一小段就能接上序号。 */
function serialize(entries: ConversationEntry[], firstSeq = 1): string {
	const at = Date.now();
	return entries.map((entry, index) => {
		const payload: Record<string, unknown> = { ...entry };
		for (const key of envelopeKeys) delete payload[key];
		return JSON.stringify({
			seq: firstSeq + index, at: entry.at ?? at, rv: RECORD_VERSION, vis: visibilityOf(entry.type), sk: isSkippableType(entry.type), ...payload,
		});
	}).join('\n') + '\n';
}

async function countLines(file: FileHandle, size: number): Promise<number> {
	const buffer = Buffer.allocUnsafe(65_536);
	let total = 0;
	for (let position = 0; position < size;) {
		const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - position), position);
		if (!bytesRead) break;
		position += bytesRead;
		total += buffer.subarray(0, bytesRead).toString('latin1').split('\n').length - 1;
	}
	return total;
}

/** 接上最后一条完整记录的序号；旧记录没有序号时按行号续接。 */
async function nextSeq(file: FileHandle, end: number): Promise<number> {
	if (end <= 0) return 1;
	const buffer = Buffer.allocUnsafe(65_536);
	let position = end - 1;
	let start = 0;
	while (position > 0) {
		const from = Math.max(0, position - buffer.length);
		const { bytesRead } = await file.read(buffer, 0, position - from, from);
		const newline = buffer.subarray(0, bytesRead).lastIndexOf(10);
		if (newline >= 0) { start = from + newline + 1; break; }
		position = from;
	}
	const head = Buffer.allocUnsafe(64);
	const { bytesRead } = await file.read(head, 0, head.length, start);
	const match = /^\{"seq":(\d+)/u.exec(head.subarray(0, bytesRead).toString('utf8'));
	// shortcut: 旧对话首次追加时全扫一次行号，之后记录自带序号就不再扫。
	return match ? Number(match[1]) + 1 : await countLines(file, end) + 1;
}

const appendFlags = constants.O_RDWR | constants.O_CREAT | constants.O_APPEND;

/** 清掉未写完的末行，返回最后一条完整记录的结束位置。 */
async function repairedEnd(file: FileHandle, stat: { size: number; ino: number; dev: number }, path: string): Promise<number> {
	const buffer = Buffer.allocUnsafe(65_536);
	let position = stat.size;
	while (position > 0) {
		const start = Math.max(0, position - buffer.length);
		const { bytesRead } = await file.read(buffer, 0, position - start, start);
		const newline = buffer.subarray(0, bytesRead).lastIndexOf(10);
		if (newline >= 0) { position = start + newline + 1; break; }
		position = start;
	}
	if (position !== stat.size) {
		// Windows 的追加句柄没有截断权限，改经同一文件的普通写句柄清掉残行。
		const repair = await openRegularFile(path, constants.O_RDWR);
		try {
			if (repair.stat.ino !== stat.ino || repair.stat.dev !== stat.dev) throw new Error('对话记录的存储位置已变化。');
			await repair.file.truncate(position);
		} finally {
			await repair.file.close();
		}
	}
	return position;
}

async function appendRecords(path: string, entries: ConversationEntry[], header: (() => Promise<SessionHeader>) | undefined, segments: string[]): Promise<void> {
	const last = segments.at(-1);
	// 归档段不续写；能续写的段先修尾行，再判断加上这批会不会超上限。
	if (last && !last.endsWith('.gz')) {
		const opened = await openRegularFile(last, appendFlags);
		try {
			const position = await repairedEnd(opened.file, opened.stat, last);
			const firstSeq = await nextSeq(opened.file, position);
			const payload = serialize(entries, firstSeq);
			if (!entries.length || position === 0 || position + Buffer.byteLength(payload) <= SEGMENT_LIMIT) {
				const lead: ConversationEntry[] = position ? [] : segments.length > 1
					? [{ type: 'segment', segment: segments.length, firstSeq }] : header ? [await header()] : [];
				const body = lead.length ? serialize([...lead, ...entries], firstSeq) : payload;
				if (body.trim()) { await opened.file.appendFile(body, 'utf8'); await opened.file.sync(); }
				return;
			}
		} finally { await opened.file.close(); }
	}
	const previous = last ? await segmentTail(last) : { seq: 0, size: 0 };
	const index = segments.length + 1;
	const target = join(dirname(path), segmentName(basename(path).slice(0, -6), index));
	const opened = await openRegularFile(target, appendFlags);
	try {
		const firstSeq = previous.seq + 1;
		// 第一段以会话头开头，后续段以段记录开头，读取时按序拼回同一条流水。
		const lead: ConversationEntry[] = segments.length
			? [{ type: 'segment', segment: index, firstSeq }] : header ? [await header()] : [];
		const batch = [...lead, ...entries];
		if (!batch.length) return;
		await opened.file.appendFile(serialize(batch, firstSeq), 'utf8');
		await opened.file.sync();
	} finally { await opened.file.close(); }
}

/** 压缩归档一段。先核对解压结果与原文逐字节一致，再删明文。 */
async function archiveSegment(path: string): Promise<void> {
	const source = await openRegularFile(path);
	let raw: Buffer;
	try { raw = await source.file.readFile(); } finally { await source.file.close(); }
	const target = `${path}.gz`;
	const temporary = `${target}-${randomUUID()}.tmp`;
	const packed = await open(temporary, 'wx', 0o600);
	try {
		try { await packed.writeFile(gzipSync(raw)); await packed.sync(); } finally { await packed.close(); }
		await rename(temporary, target);
	} catch (error) {
		await unlinkIfExists(temporary);
		throw error;
	}
	const check = await openRegularFile(target);
	try {
		if (!gunzipSync(await check.file.readFile()).equals(raw)) throw new Error('归档后的对话记录与原文不一致。');
	} catch (error) {
		await unlinkIfExists(target);
		throw error;
	} finally { await check.file.close(); }
	await unlink(path);
}

async function readQueued(paths: string[], id: string): Promise<Map<string, QueuedMessage>> {
	const queue = new Map<string, QueuedMessage>();
	for await (const entry of conversationRecords(paths)) replayQueueEntry(id, queue, entry);
	return queue;
}

async function readSubagentIndex(paths: string[], id: string) {
	const index = createSubagentRecordIndex(id);
	for await (const entry of conversationRecords(paths)) index.observe(entry);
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

async function conversationSummary(paths: string[], id: string): Promise<ConversationSummary | undefined> {
	const last = paths.at(-1);
	if (!last) return undefined;
	const stat = await lstat(last).catch(() => undefined);
	if (!stat) return undefined;
	// 标题在首段，最新状态与回复在末段；中间段不必解压。
	const read = paths.length > 1 ? [paths[0]!, last] : paths;
	try {
		const queue = new Map<string, QueuedMessage>();
		let latestReply: string | undefined;
		let kind: ConversationSummary['kind'];
		let workspacePath: string | undefined;
		const summary = (instruction: string, status: ConversationSummary['status'] = 'idle') =>
			({ id, ...(kind && { kind }), title: instruction.trim().replace(/\s+/g, ' ').slice(0, 80), updatedAt: stat.mtimeMs,
				status, ...(workspacePath && !kind && { workspacePath }), ...(latestReply && { latestReply }) });
		let firstTitle: string | undefined;
		let hasSideRecords = false;
		let hasRecords = false;
		let lastStatus: ConversationSummary['status'] = 'idle';
		for await (const entry of conversationRecords(read)) {
			if (entry.type !== 'session' && entry.type !== 'segment') hasRecords = true;
			if ((entry.type === 'start' && entry.task.request.conversationKind === 'dialog')
				|| (entry.type === 'queue-add' && entry.message.request.conversationKind === 'dialog')) kind = 'dialog';
			replayQueueEntry(id, queue, entry);
			if (isQueueEntry(entry)) continue;
			if (entry.type === 'start') {
				firstTitle ??= entry.task.request.instruction;
				lastStatus = 'interrupted';
				const workspace = entry.task.request.workspace;
				workspacePath = workspace?.mode === 'directory' ? workspace.path : undefined;
			} else if (entry.type === 'messages') latestReply = latestConversationReply(entry.messages) ?? latestReply;
			else if (entry.type === 'finish') {
				lastStatus = entry.status;
				if (entry.partial?.trim()) latestReply = conversationPreview(entry.partial);
			}
			else if (entry.type === 'side-file' || entry.type === 'side-usage') hasSideRecords = true;
		}
		const first = queue.values().next().value;
		if (firstTitle === undefined && first?.request.workspace?.mode === 'directory') workspacePath = first.request.workspace.path;
		return firstTitle !== undefined ? summary(firstTitle, lastStatus) : first ? summary(first.request.instruction)
			: !hasRecords || hasSideRecords ? summary('未命名对话') : undefined;
	} catch (error) {
		if (!(error instanceof ConversationRecordError)) throw error;
		return { id, title: '无法读取对话标题', updatedAt: stat.mtimeMs };
	}
}

/** 会话头里除身份与时间之外的环境信息，由宿主注入；拿不到时按「未启用/未知」解释。 */
export type SessionEnvironment = Omit<SessionHeader, 'type' | 'conversationId' | 'createdAt'>;

/** 每个会话在当前笔记库的插件目录拥有独立的本地记录。 */
export function createConversationStore(directory: string, recordMigrationChange?: (id: string, body: string | null) => Promise<void>, cacheDirectory?: string, environment?: (id: string) => SessionEnvironment | Promise<SessionEnvironment>, perConversation = false): ConversationStore {
	const root = resolve(directory);
	const pointer = join(root, 'last-opened');
	const directoryFor = (id: string) => {
		if (!perConversation) return root;
		const directory = conversationDirectory(root, id);
		for (const candidate of [dirname(root), root, directory]) {
			const stat = lstatSync(candidate, { throwIfNoEntry: false });
			if (!stat) continue;
			const uid = process.getuid?.();
			if (!stat.isDirectory() || realpathSync(candidate) !== candidate
				|| (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o022) !== 0))) {
				throw new Error('对话记录的私有目录已变化。');
			}
		}
		return directory;
	};
	const listDirectory = (directory: string) => readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
		if (isMissing(error)) return [];
		throw error;
	});
	const identifiers = async () => {
		const files = await listDirectory(root);
		return new Set(files.flatMap((entry) => {
			if (perConversation) return entry.isDirectory() && idPattern.test(entry.name) ? [entry.name] : [];
			const name = entry.name;
			const id = primaryId(name) ?? (name.endsWith(goalSuffix) ? name.slice(0, -goalSuffix.length) : undefined);
			return entry.isFile() && id && idPattern.test(id) ? [id] : [];
		}));
	};
	async function ensureDirectory(id: string) {
		await mkdir(root, { recursive: true, mode: 0o700 });
		if (!perConversation) return;
		await ensurePrivateStoredDirectory(root);
		await ensurePrivateStoredDirectory(directoryFor(id));
	}
	const sessionHeader = async (id: string): Promise<SessionHeader> => ({
		type: 'session', conversationId: id, createdAt: Date.now(), ...await environment?.(id),
	});
	const logPath = (id: string) => {
		checkId(id);
		return join(directoryFor(id), `${id}.jsonl`);
	};
	const workspacePath = (id: string) => join(directoryFor(id), `${id}.workspace.json`);
	async function readWorkspace(id: string): Promise<WorkspaceRecord | undefined> {
		const path = workspacePath(id);
		if (!await storageStat(path)) return;
		const { file, stat } = await openStoredFile(path, true);
		let record: WorkspaceRecord | null;
		try {
			if (stat.size > 128 * 1024) throw new Error('工作区记录超出大小限制。');
			record = JSON.parse(await file.readFile('utf8')) as WorkspaceRecord | null;
		} finally { await file.close(); }
		if (!record || !validWorkspace(record.workspace) || (record.locked !== undefined && record.locked !== true)) {
			throw new Error('工作区记录无效，请重新选择目录。');
		}
		return record;
	}
	async function workspaceLocked(id: string, path: string, record?: WorkspaceRecord): Promise<boolean> {
		if (record?.locked || (await readGoal(id))?.goal) return true;
		for await (const entry of conversationRecords(await segmentsFor(path))) {
			if (entry.type === 'start' || entry.type === 'queue-add' || entry.type === 'subagent'
				|| entry.type === 'plan-enter' || entry.type === 'chat-tasks') return true;
		}
		return false;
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
		const run = (await replayConversation(id, conversationRecords(segments))).runs.at(-1);
		if (run?.request.intent === 'plan' && idPattern.test(run.state.taskId)) run.planDraft = await readPlan(id, run.state.taskId);
		return run;
	}
	async function readGoal(id: string) {
		const opened = await openIfExists(goalPath(id));
		if (!opened) return undefined;
		const { file, stat } = opened;
		try {
			if (stat.size > goalSizeLimit) throw new Error('目标记录过大。');
			const saved = JSON.parse(await file.readFile('utf8')) as { conversationId?: unknown; goal?: unknown } | null;
			const goal = saved?.goal === null ? null : parseChatGoal(saved?.goal);
			if (saved?.conversationId !== id || goal === undefined) throw new Error('目标记录格式无效。');
			return { goal, updatedAt: stat.mtimeMs };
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
				await appendRecords(path, entries, () => sessionHeader(id), await segmentsFor(path));
				if (index) subagentIndexes.set(path, index);
			} catch (error) {
				// 批次校验或写入失败后，下次以实际落盘的内容重建索引。
				subagentIndexes.delete(path);
				throw error;
			}
		});
	}

	// 只保留最近使用的清单；普通追加只解析新记录，改写或换段会使索引失效。
	const boards = new Map<string, { board: ChatTaskBoard; segment: string; ino: number; size: number; mtime: number; lines: number }>();
	async function readBoard(id: string, path: string) {
		const segments = await segmentsFor(path);
		const last = segments.at(-1);
		const opened = last && !last.endsWith('.gz') ? await openIfExists(last) : undefined;
		const cached = boards.get(path);
		// 末段仍是同一个明文文件且只增长时，才沿用上次的增量前缀。
		const prefix = opened && cached && cached.segment === last && opened.stat.ino === cached.ino
			&& (opened.stat.size > cached.size || (opened.stat.size === cached.size && opened.stat.mtimeMs === cached.mtime))
			? cached : undefined;
		const board = prefix?.board ?? new ChatTaskBoard(id);
		const counter = { n: prefix?.lines ?? 0 };
		boards.delete(path);
		try {
			if (prefix && opened) {
				for await (const entry of readRecords(opened.file, opened.stat.size, prefix.size, counter)) board.observe(entry);
			} else {
				for await (const entry of conversationRecords(segments, counter)) board.observe(entry);
			}
			if (opened && last) {
				const { stat } = opened;
				const lastByte = Buffer.alloc(1);
				if (!stat.size || (await opened.file.read(lastByte, 0, 1, stat.size - 1)).bytesRead === 1 && lastByte[0] === 10) {
					if (boards.size >= 8) boards.delete(boards.keys().next().value!);
					boards.set(path, { board, segment: last, ino: stat.ino, size: stat.size, mtime: stat.mtimeMs, lines: counter.n });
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

	async function listSummary(id: string): Promise<ConversationSummary | undefined> {
		const names = new Set((await listDirectory(directoryFor(id))).filter((file) => file.isFile()).map(({ name }) => name));
		let summary = await conversationSummary(await segmentsFor(logPath(id)), id);
		if (!summary && names.has(`${id}${goalSuffix}`)) {
			const saved = await readGoal(id).catch(() => undefined);
			if (saved?.goal) summary = { id, title: saved.goal.objective.trim().replace(/\s+/g, ' ').slice(0, 80), updatedAt: saved.updatedAt,
				workspacePath: saved.goal.workspace?.mode === 'directory' ? saved.goal.workspace.path : undefined };
		}
		if (!summary) return;
		if (!summary.kind && names.has(`${id}.workspace.json`)) {
			const workspace = (await readWorkspace(id).catch(() => undefined))?.workspace;
			if (workspace) summary.workspacePath = workspace.mode === 'directory' ? workspace.path : undefined;
		}
		const title = await readSmallText(titlePath(id), titleLimit * 4).catch(() => undefined);
		if (title && title.length <= titleLimit) summary.title = title;
		if (names.has(archiveName(id))) summary.archived = true;
		if (names.has(shellJobsName(id)) && await readShellJobs(id).then((jobs) => jobs.some((job) => job.unread)).catch(() => false)) {
			summary.unreadResult = true;
		}
		return summary;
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
		await writeAtomically(traceIndexPath, JSON.stringify({ version: traceIndexVersion, sessions: [...index.values()] }));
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
				const entries = conversationRecords(paths, undefined, (path, start, bytes) => { position = [segments.get(path)!, start, bytes]; });
				return { thread, entries, position: () => position };
			});
			const { requests, title, createdAt } = await collectModelTrace(logs, signal);
			const renamed = await readSmallText(titlePath(id), titleLimit * 4).catch(() => undefined);
			const after = await traceFiles(id, signal);
			if (files.revision === after.revision) return { files, row: { revision: files.revision,
				session: { id, createdAt, title: renamed && renamed.length <= titleLimit ? renamed : title ?? '', requests } } };
			files = after;
		}
		throw new Error('读取期间会话记录发生变化。');
	}

	const store: ConversationStore = {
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
		getSummary: listSummary,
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
					for await (const entry of conversationRecords(segments)) {
						if (entry.type !== 'start') continue;
						owner = entry.task.request.conversationId;
						break;
					}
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
		async list() {
			const chats: ConversationSummary[] = [];
			for (const id of await identifiers()) {
				const summary = await listSummary(id);
				if (summary) chats.push(summary);
			}
			return chats.sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
		},
		async load(id) {
			const path = logPath(id);
			await writeQueue.get(path.toLowerCase())?.catch(() => {});
			const segments = await segmentsFor(path);
			let snapshot: ConversationSnapshot = { id, runs: [] };
			if (segments.length) {
				{
					snapshot = await replayConversation(id, conversationRecords(segments));
					if (!snapshot.runs.length && !snapshot.queue?.length && !snapshot.subagents?.length) snapshot.emptySaved = true;
					const latest = snapshot.runs.at(-1);
					if (latest?.request.intent === 'plan' && idPattern.test(latest.state.taskId)) {
						const draft = await readPlan(id, latest.state.taskId);
						if (draft) latest.planDraft = draft;
					}
					const compact = await readCompaction(id);
					if (!snapshot.manualCompaction && compact && snapshot.runs.some(({ state }) => state.taskId === compact.throughTaskId)) snapshot.manualCompaction = compact;
				}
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
				await writeAtomically(goalPath(id), data);
			});
		},
		async assetReferences(id) {
			const found = new Set<string>();
			const collect = async (path: string) => {
				for await (const record of conversationRecords(await segmentsFor(path))) {
					for (const file of assetPaths(JSON.stringify(record).replaceAll('\\\\', '\\'))) found.add(file);
				}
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
		async fork(id, taskId) {
			const path = logPath(id);
			const branchId = randomUUID();
			return enqueue(path, async () => {
				if (!taskId) await requireConversation(id, path);
				const entries = taskId ? await readThroughTask(await segmentsFor(path), id, taskId, true) : [];
				// A fork keeps the same addresses inside its own root but receives fresh thread identities.
				const ids = new Map(entries.flatMap((entry) => entry.type === 'subagent' && entry.record.kind === 'create' && entry.record.thread
					? [[entry.agentId, randomUUID()] as const] : []));
				const remap = (agentId: string) => ids.get(agentId) ?? agentId;
				const remapRun = (entry: ConversationEntry) => {
					if (entry.type === 'start') entry.task.request.conversationId = branchId;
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
						if (record.agent.parentId) record.agent.parentId = remap(record.agent.parentId);
					} else if (record.kind === 'run') remapRun(record.entry);
					else if (record.kind === 'note' || record.kind === 'visibility') {
						const note = record.kind === 'note' ? record.note : record.notification;
						if (note) { note.from = remap(note.from); note.to = remap(note.to); }
					} else if (record.kind === 'request') record.request.agentId = entry.agentId;
					else if (record.kind === 'schedule') record.task.request.conversationId = branchId;
				};
				for (const entry of entries) {
					if (entry.type === 'session') entry.conversationId = branchId;
					else if (entry.type === 'subagent') remapThread(entry);
					else remapRun(entry);
				}
				// 新文件必须自带会话头；旧对话分叉时就地补一条。
				if (entries[0]?.type !== 'session') entries.unshift(await sessionHeader(branchId));
				let branch = await replayConversation(branchId, entries);
				await ensureDirectory(branchId);
				const copiedDrafts: string[] = [];
				const referenced = new Set(assetPaths(JSON.stringify(entries).replaceAll('\\\\', '\\')));
				const inherited = perConversation ? await loadAssetPaths(directoryFor(id)) : new Map<string, string>();
				// 整理摘要记在流水末尾，落在分叉边界之后：只带原对话仍生效的那一条，旧版文件仅供兼容读取。
				const compact = branch.runs.length
					? (await replayConversation(id, await readAllRecords(await segmentsFor(path)))).manualCompaction ?? await readCompaction(id)
					: undefined;
				const carriedCompact = compact && !branch.manualCompaction && branch.runs.some(({ state }) => state.taskId === compact.throughTaskId)
					? compact : undefined;
				if (carriedCompact) for (const file of assetPaths(JSON.stringify(carriedCompact))) referenced.add(file);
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
					const cutoff = [...entries].reverse().find((entry) => entry.type !== 'truncate-from')?.seq ?? 0;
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
						const owned = [...referenced].filter((file) => file.startsWith(`.scribe-ai/conversations/${id}/`) || inherited.has(file));
						const aliases = await copyConversationAssets(dirname(dirname(root)), branchId, owned, inherited);
						await saveAssetPaths(directoryFor(branchId), aliases);
					}
					// 序号按写入位置重排，摘要必须在线程截断点算完之后再追加。
					if (carriedCompact) {
						entries.push({ type: 'audit', taskId: carriedCompact.throughTaskId, audit: { kind: 'manual-compaction-applied',
							at: Date.now(), throughTaskId: carriedCompact.throughTaskId, summary: carriedCompact.text, requestId: carriedCompact.requestId } });
						branch.manualCompaction = carriedCompact;
					}
					await writeAtomically(logPath(branchId), serialize(entries));
					if (perConversation) branch = await replayConversation(branchId, conversationRecords(await segmentsFor(logPath(branchId))));
					for (const { state, runSummary } of branch.runs) if (runSummary && idPattern.test(state.taskId)) {
						await writeAtomically(progressPath(branchId, state.taskId), JSON.stringify(runSummary, null, 2) + '\n').catch(() => {});
					}
				} catch (error) {
					if (perConversation) await rm(directoryFor(branchId), { recursive: true, force: true }).catch(() => {});
					await rm(threadDirectory(branchId), { recursive: true, force: true }).catch(() => {});
					await unlinkIfExists(videoJobsPath(branchId)).catch(() => {});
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
				const snapshot = await replayConversation(id, [...await readAllRecords(await segmentsFor(path)), marker, ...entries]);
				await appendRecords(path, [marker, ...entries], undefined, await segmentsFor(path));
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
		async saveWorkspace(id, record, guarded) {
			const path = logPath(id);
			await enqueue(path, async () => {
				if (deletedLogs.has(path.toLowerCase())) throw new MissingConversationError('对话已删除。');
				const previous = await readWorkspace(id);
				const segments = await segmentsFor(path);
				const locked = await workspaceLocked(id, path, previous);
				const commit = await guarded(previous, locked);
				await ensureDirectory(id);
				if (!segments.length) await appendRecords(path, [], () => sessionHeader(id), []);
				const stored = { ...record, ...(locked && { locked: true }) };
				await writeAtomically(workspacePath(id), JSON.stringify(stored));
				try { commit(); }
				catch (error) {
					if (previous) await writeAtomically(workspacePath(id), JSON.stringify(previous));
					else await unlinkIfExists(workspacePath(id));
					throw error;
				}
			});
		},
		async createEmpty(id, title) {
			const path = logPath(id);
			await enqueue(path, async () => {
				await ensureDirectory(id);
				const file = await open(path, 'wx', 0o600);
				await file.close();
				await appendRecords(path, [], () => sessionHeader(id), []);
				if (title) await writeAtomically(titlePath(id), title);
			});
		},
		async rename(id, title) {
			const path = logPath(id);
			const value = title.trim();
			if (!value || value.length > titleLimit) throw new Error('请输入 1 到 120 个字符的对话名称。');
			await enqueue(path, async () => {
				await requireConversation(id, path);
				await writeAtomically(titlePath(id), value);
			});
		},
		async setArchived(id, archived) {
			const path = logPath(id);
			await enqueue(path, async () => {
				await requireConversation(id, path);
				if (archived) {
					if ((await readQueued(await segmentsFor(path), id)).size) throw new Error('有排队消息的对话不能归档。');
					await writeAtomically(archivePath(id), '1\n');
				}
				else await unlinkIfExists(archivePath(id));
			});
		},
		async saveManualCompaction(id, summary) {
			const path = logPath(id);
			if (!summary.text.trim() || Buffer.byteLength(summary.text) > 4_096) throw new Error('整理后的摘要格式无效。');
			await enqueue(path, async () => {
				const entries = await readThroughTask(await segmentsFor(path), id, summary.throughTaskId, true);
				const snapshot = await replayConversation(id, entries);
				if (!snapshot.runs.some(({ state }) => state.taskId === summary.throughTaskId)) {
					throw new Error('对话已变化，请重新整理。');
				}
				await appendRecords(path, [{ type: 'audit', taskId: summary.throughTaskId, audit: { kind: 'manual-compaction-applied',
					at: Date.now(), throughTaskId: summary.throughTaskId, summary: summary.text, requestId: summary.requestId } }], undefined, await segmentsFor(path));
			});
		},
		async delete(id, expected, signal) {
			const path = logPath(id);
			const referenced = !perConversation && cacheDirectory ? await savedImagePaths(store, id).catch(() => new Set<string>()) : new Set<string>();
			if (!perConversation) for (const image of draftImagePaths(store, id)) referenced.add(image);
			await enqueue(path, () => enqueue(pointer, async () => {
				const selected = await readPointer(pointer);
				if (expected) {
					const current = await listSummary(id);
					if (!current || current.title !== expected.title || current.updatedAt !== expected.updatedAt
						|| current.archived !== expected.archived || current.workspacePath !== expected.workspacePath) throw new Error('待删除的对话在审批期间已变化，请重新核对。');
				}
				signal?.throwIfAborted();
				await recordMigrationChange?.(id, null);
				if (perConversation) {
					if (await storageStat(directoryFor(id))) await ensurePrivateStoredDirectory(directoryFor(id));
					await rm(directoryFor(id), { recursive: true, force: true });
					deletedLogs.add(path.toLowerCase());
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
					await rm(threadDirectory(id), { recursive: true, force: true });
				}
				boards.delete(path);
				subagentIndexes.delete(path);
				if (selected?.toLowerCase() === id.toLowerCase()) await unlinkIfExists(pointer);
			}));
			await enqueue(traceIndexPath, async () => {
				await loadTraceIndex();
				if (traceIndex.delete(id)) await saveTraceIndex(traceIndex);
			});
			changedTasks(path);
			if (!perConversation && cacheDirectory) await removeConversationSpills(cacheDirectory, id, referenced, () => retainedImagePaths(store, id));
		},
		async archiveInactive(retentionDays, now = Date.now()) {
			if (!(retentionDays > 0)) return;
			for (const id of await identifiers()) {
				const path = logPath(id);
				await enqueue(path, async () => {
					if (deletedLogs.has(path.toLowerCase())) return;
					const segments = await segmentsFor(path);
					const last = segments.at(-1);
					if (!last) return;
					const stat = await lstat(last).catch(() => undefined);
					if (!stat || now - stat.mtimeMs < retentionDays * MS_PER_DAY) return;
					// 只压缩，不删除对话记录；再次追加时会开新的明文段。
					for (const segment of segments) if (!segment.endsWith('.gz')) await archiveSegment(segment);
				});
			}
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
				await writeAtomically(pointer, `${id}\n`);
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

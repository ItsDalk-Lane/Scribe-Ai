import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { open, readdir, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelUsageEvent, ModelUsageKind } from '../../types';
import { hasFileErrorCode } from '../../tools/support/pathUtils';
import { ensureStoredDirectory, openStoredFile } from './jsonFile';

const usageKinds: readonly ModelUsageKind[] = ['main', 'review', 'summary', 'video', 'pdf', 'document', 'quick-action', 'completion', 'knowledge', 'memory-retro', 'memory-deep', 'memory-extract', 'memory-reconcile', 'memory-consolidate', 'memory-wiki', 'cache-warming'];

/** 用量账本的一条记录：一次实际发出的模型请求。只保存供应商、模型、时间和用量，不保存对话内容。 */
export interface UsageRecord {
	/** 请求收尾时的本地时间戳（毫秒）。 */
	at: number;
	providerId: string;
	model: string;
	kind: ModelUsageKind;
	/** 服务商实报的提示词总数，包含缓存读写部分。以下用量字段在服务商未报告时缺省。 */
	prompt?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	/** 本次请求的 Token 合计；服务商未报告合计时由提示词和输出相加。 */
	total?: number;
	/** 服务商报告的费用；未报告时缺省。 */
	cost?: number;
}

/**
 * 把通信层结算的一次发送换算成账本记录。提示词只取服务商实报值，
 * 估算值只用于补全合计，与服务对话用量面板的口径一致。
 */
export function usageRecord({ at, providerId, model, kind, receipt }: ModelUsageEvent): UsageRecord {
	const reported = receipt.reportedUsage;
	const estimated = receipt.estimatedUsage;
	// 提示词总数优先取服务商实报值；只报告输入数时加上缓存读写部分，这些协议的输入数不含缓存。
	const prompt = reported?.prompt ?? (reported?.input !== undefined
		? reported.input + (reported.cacheRead ?? 0) + (reported.cacheWrite ?? 0) : undefined);
	const output = estimated?.output ?? reported?.output;
	const counted = prompt ?? estimated?.prompt;
	return {
		at, providerId, model, kind,
		...(prompt !== undefined && { prompt }),
		...(output !== undefined && { output }),
		...(reported?.cacheRead !== undefined && { cacheRead: reported.cacheRead }),
		...(reported?.cacheWrite !== undefined && { cacheWrite: reported.cacheWrite }),
		total: estimated?.total ?? reported?.total ?? (counted !== undefined && output !== undefined ? counted + output : undefined),
		...(receipt.cost !== undefined && { cost: receipt.cost }),
	};
}

const monthFile = /^(\d{4})-(0[1-9]|1[0-2])\.jsonl$/u;
const textLength = 1024;
const appendFlags = constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function pad(value: number): string {
	return value < 10 ? '0' + value : String(value);
}

function count(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function text(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= textLength;
}

export function isUsageRecord(value: unknown): value is UsageRecord {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const { at, providerId, model, kind, prompt, output, cacheRead, cacheWrite, total, cost } = value as Record<string, unknown>;
	return Number.isSafeInteger(at) && (at as number) > 0 && text(providerId) && text(model)
		&& (usageKinds as readonly unknown[]).includes(kind)
		&& [prompt, output, cacheRead, cacheWrite, total, cost].every((sample) => sample === undefined || count(sample));
}

/** 记录所在月份的文件名，按本地时间分月。 */
export function usageMonthFile(at: number): string {
	const date = new Date(at);
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}.jsonl`;
}

async function openAppend(path: string) {
	const file = await open(path, appendFlags, 0o600);
	try {
		const stat = await file.stat();
		// 不跟随符号链接，并沿用存储层对多硬链接文件的限制。
		if (!stat.isFile() || stat.nlink !== 1) throw new Error('Scribe Ai 的数据文件无效。');
		return { file, stat };
	} catch (error) {
		await file.close();
		throw error;
	}
}

/** 清掉强制退出留下的未写完末行，避免新记录接在半行后面一起无法解析。 */
async function repairTail(file: FileHandle, path: string, stat: Stats): Promise<void> {
	if (!stat.size) return;
	const last = Buffer.allocUnsafe(1);
	await file.read(last, 0, 1, stat.size - 1);
	if (last[0] === 10) return;
	const buffer = Buffer.allocUnsafe(65_536);
	let position = stat.size;
	while (position > 0) {
		const start = Math.max(0, position - buffer.length);
		const { bytesRead } = await file.read(buffer, 0, position - start, start);
		const newline = buffer.subarray(0, bytesRead).lastIndexOf(10);
		if (newline >= 0) {
			position = start + newline + 1;
			break;
		}
		position = start;
	}
	// Windows 的追加句柄没有截断权限，改经同一文件的普通写句柄清掉残行。
	const repair = await open(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const current = await repair.stat();
		if (current.ino !== stat.ino || current.dev !== stat.dev) throw new Error('用量账本的存储位置已变化。');
		await repair.truncate(position);
	} finally {
		await repair.close();
	}
}

async function appendLine(path: string, line: string): Promise<void> {
	const { file, stat } = await openAppend(path);
	try {
		await repairTail(file, path, stat);
		await file.appendFile(line, 'utf8');
		await file.sync();
	} finally {
		await file.close();
	}
}

async function readFileText(path: string): Promise<string | undefined> {
	const opened = await openStoredFile(path).catch((error: unknown) => {
		if (!hasFileErrorCode(error, 'ENOENT')) throw error;
	});
	if (!opened) return undefined;
	try {
		return await opened.file.readFile('utf8');
	} finally {
		await opened.file.close();
	}
}

/**
 * 创建用量账本。记录按月追加到 `<目录>/YYYY-MM.jsonl`，每行一条 JSON。
 * 创建时不访问磁盘，首次读写时才建立目录。读取时跳过空行、无法解析的行和不符合结构的记录，
 * 强制退出留下的半行不会让整个账本不可用。
 */
export function openUsageLedger(directory: string) {
	let ready: Promise<void> | undefined;
	let records: UsageRecord[] | undefined;
	let loading: Promise<UsageRecord[]> | undefined;
	let writes: Promise<void> = Promise.resolve();
	let earliest: number | undefined;
	const listeners = new Set<() => void>();
	const open = () => (ready ??= ensureStoredDirectory(directory));

	async function readAll(): Promise<UsageRecord[]> {
		const names = (await readdir(directory)).filter((name) => monthFile.test(name)).sort();
		const all: UsageRecord[] = [];
		for (const name of names) {
			const body = await readFileText(join(directory, name));
			if (body === undefined) continue;
			for (const line of body.split('\n')) {
				if (!line) continue;
				try {
					const value: unknown = JSON.parse(line);
					if (isUsageRecord(value)) all.push(value);
				} catch {
					// 强制退出可能留下未写完的最后一行。
				}
			}
		}
		return all.sort((a, b) => a.at - b.at);
	}

	/** 首次调用时读入全部记录，之后直接返回内存中的副本。 */
	async function load(): Promise<readonly UsageRecord[]> {
		await open();
		if (!records) {
			const pending = (loading ??= readAll().finally(() => { loading = undefined; }));
			records = await pending;
			earliest = records[0]?.at;
		}
		return records;
	}

	async function record(entry: UsageRecord): Promise<void> {
		const line = JSON.stringify(entry) + '\n';
		const path = join(directory, usageMonthFile(entry.at));
		await open();
		// 同一文件内的追加串行执行，保证行与行不交错。
		const write = writes.then(() => appendLine(path, line));
		writes = write.catch(() => {});
		await write;
		if (records) {
			records.push(entry);
			earliest = earliest === undefined ? entry.at : Math.min(earliest, entry.at);
		}
		for (const listener of [...listeners]) listener();
	}

	return {
		load,
		record,
		/** 账本最早一条记录的时刻；尚未读入或账本为空时为 undefined。 */
		firstAt: () => earliest,
		/** 登记写入通知，返回取消函数。 */
		subscribe(listener: () => void): () => void {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
	};
}

export type UsageLedger = ReturnType<typeof openUsageLedger>;

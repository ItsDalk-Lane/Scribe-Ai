import { Buffer } from 'node:buffer';
import type { PreparedTool, ToolContext, ToolDefinition } from '../../types';
import { checkTextSize, fileFingerprint, fileToolInput, MAX_TEXT_BYTES, prepareFileChange, readToolFile, requiredText } from '../support/fileAccess';
import { isSensitiveFile } from '../support/fileBackups';
import { authorizedLineRange, recheckToolPath, resolveToolPath, type ResolvedToolPath } from '../support/pathUtils';
import type { ExtractField, ExtractResult } from './browserPage';

export interface Extraction {
	selector: string;
	fields: Record<string, ExtractField>;
	trim: boolean;
}
export interface PageInfo {
	sequence?: number;
	title?: string;
}
export interface PageRecord extends Extraction, ExtractResult, PageInfo {
	title: string;
	source: string;
	capturedAt: string;
	characterCount: number;
	checksum: string;
}

export function integer(value: unknown, fallback: number, min: number, max: number) {
	if (value === undefined) return fallback;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`请输入 ${min} 至 ${max} 的整数。`);
	return value;
}

function characters(rows: ExtractResult['rows'], fields: Extraction['fields']) {
	const key = Object.keys(fields).find(name => fields[name] === 'textContent');
	return key ? rows.reduce((total, row) => total + Array.from(row[key]!).length, 0) : 0;
}

export function pageRecord(query: Extraction, result: ExtractResult, source: string, info: PageInfo): PageRecord {
	const data = { ...query, ...result, ...info, source, capturedAt: new Date().toISOString(), characterCount: characters(result.rows, query.fields) };
	return { ...data, checksum: fileFingerprint(JSON.stringify(data)) };
}

export function numberedPath(prefix: string, sequence: number) {
	if (prefix.length > 1_024 || /[\r\n\0]/u.test(prefix)) throw new Error('请提供有效的 JSON 路径前缀。');
	return prefix + String(sequence).padStart(3, '0') + '.json';
}

// 仅保留本任务已校验的网页记录，不用网页字段作为临时路径。与目录缓存分开，避免切换目录丢失已取结果。
const stagedPages = new WeakMap<ToolContext['task'], { bytes: number; records: Map<string, PageRecord> }>();

export function stagedPage(ctx: ToolContext, catalogId: string, sequence: number) {
	return stagedPages.get(ctx.task)?.records.get(catalogId + '/' + sequence);
}

export function stagePage(ctx: ToolContext, catalogId: string, record: PageRecord) {
	const batch = stagedPages.get(ctx.task) ?? { bytes: 0, records: new Map<string, PageRecord>() };
	const key = catalogId + '/' + record.sequence;
	if (!record.sequence || batch.records.has(key)) throw new Error('该序号已有暂存内容，请核对后继续。');
	const bytes = Buffer.byteLength(JSON.stringify(record));
	if (batch.records.size >= 500 || batch.bytes + bytes > 4 * MAX_TEXT_BYTES) {
		throw new Error('本任务暂存已达上限。先合并已取范围，其余内容用 prefix 保存分项 JSON。');
	}
	batch.records.set(key, record);
	batch.bytes += bytes;
	stagedPages.set(ctx.task, batch);
}

/** 复核失败的页不能混入成品。只撤销本次复核的版本，保留已成功的其他页。 */
export function discardStagedPage(ctx: ToolContext, catalogId: string, sequence: number, checksum: string) {
	const batch = stagedPages.get(ctx.task);
	const key = catalogId + '/' + sequence;
	const page = batch?.records.get(key);
	if (!batch || !page || page.checksum !== checksum) return;
	batch.records.delete(key);
	batch.bytes -= Buffer.byteLength(JSON.stringify(page));
}

/** 只对按原顺序排列的正文计算摘要，独立于字段名、额外链接列和采集时间。 */
export function textHash(record: Pick<ExtractResult, 'rows'>, fields: Extraction['fields']) {
	const key = Object.keys(fields).find(name => fields[name] === 'textContent');
	return key ? fileFingerprint(JSON.stringify(record.rows.map(row => row[key]))) : undefined;
}

// 复核依据仅属于本次任务和这个版本的记录。不能由网页、JSON 文件或模型传入成功标记。
const verifiedEnds = new WeakMap<ToolContext['task'], Map<string, { length: number; hash: string }>>();

interface BatchReceipt {
	id: string;
	start: number;
	end: number;
	profile: string;
	checksum: string;
	verified: boolean;
	mode: ToolContext['permissions']['executionMode'];
}

/** 不保存网页或复制正文。只能由本次实际提取成功的步骤提供，不能从模型参数或旧日志恢复。 */
export interface BrowserBatch {
	previous?: BatchReceipt;
	completed?: BatchReceipt;
	steering?: AbortSignal;
}

export function previousBatch(ctx: ToolContext, required: unknown, id: string | undefined) {
	if (required === undefined || required === false) return;
	if (required !== true) throw new Error('afterBatch 必须为布尔值。');
	const prior = ctx.browserBatch?.previous;
	if (!prior || prior.id !== id || ctx.browserBatch?.steering?.aborted || prior.mode !== ctx.permissions.executionMode
		|| stagedPage(ctx, prior.id, prior.end)?.checksum !== prior.checksum
		|| (prior.verified && !verifiedEnds.get(ctx.task)?.has(prior.checksum))) {
		throw new Error('没有紧邻的同目录成功暂存回执，或任务、授权、核验状态已变化。请检查已完成范围后再决定下一步。');
	}
	return prior;
}

export function verifyReopenedPage(ctx: ToolContext, checksum: string, saved: PageRecord | undefined, source: string, fresh: ExtractResult) {
	if (!saved || saved.checksum !== checksum || source !== saved.source || fresh.firstIsHeading !== saved.firstIsHeading
		|| textHash(fresh, saved.fields) !== textHash(saved, saved.fields)) {
		throw new Error('重开末页的来源或正文与本地记录不一致。');
	}
	const key = Object.keys(saved.fields).find(name => saved.fields[name] === 'textContent');
	const tail = key && fresh.rows.at(-1)?.[key];
	if (!tail) throw new Error('末页缺少可复核的末段。');
	const checks = verifiedEnds.get(ctx.task) ?? new Map<string, { length: number; hash: string }>();
	if (checks.size >= 500) checks.delete(checks.keys().next().value!);
	checks.set(checksum, { length: tail.length, hash: fileFingerprint(tail) });
	verifiedEnds.set(ctx.task, checks);
}

export function forgetRecheck(ctx: ToolContext, checksum: string) {
	verifiedEnds.get(ctx.task)?.delete(checksum);
}

export function receipt(record: PageRecord) {
	const { rows, source, title, sequence, count, characterCount, checksum, capturedAt } = record;
	return { source, title, sequence, count, characterCount, checksum, capturedAt, textHash: textHash(record, record.fields), rowsHash: fileFingerprint(JSON.stringify(rows)) };
}

export async function recordPath(ctx: ToolContext, name: string, mode: 'read' | 'write', extension = '.json') {
	const path = await resolveToolPath(ctx, name, mode, { allowMissing: mode === 'write' });
	if (![path.requestedVaultPath, path.vaultPath].every(p => p?.toLowerCase().endsWith(extension) && !/(^|\/)\./u.test(p))
		|| isSensitiveFile(ctx, path) || authorizedLineRange(ctx, path)) {
		throw new Error(`请选择工作区中获准完整访问的普通 ${extension} 文件。`);
	}
	return path;
}

// The outer tool approves the complete list of destinations before any navigation.
// Only create new files at the exact locations in that preview.
export async function createOutput(ctx: ToolContext, target: ResolvedToolPath, content: string) {
	if (target.stat) throw new Error('目标文件已存在，请使用新路径。');
	const change = await prepareFileChange(ctx, target.requestedPath, () => content, { allowMissing: true, createAt: target.absolutePath });
	if (change.approval?.humanRequired || change.approval?.editableNote
		|| (change.approval && change.approval.target !== target.displayPath && change.approval.target !== target.absolutePath)) {
		throw new Error('写入目标或审批条件已变化。');
	}
	await change.run();
}

export async function loadRecord(ctx: ToolContext, path: ResolvedToolPath): Promise<PageRecord> {
	const file = await recheckToolPath(ctx, path, 'read');
	if (authorizedLineRange(ctx, file)) throw new Error('读取提取记录需要完整文件权限。');
	const raw = await readToolFile(ctx, file);
	try {
		const parsed = JSON.parse(raw) as PageRecord;
		const { checksum, ...data } = parsed;
		if (checksum === fileFingerprint(JSON.stringify(data)) && typeof data.title === 'string' && typeof data.source === 'string'
			&& typeof data.capturedAt === 'string' && new Date(data.capturedAt).toISOString() === data.capturedAt
			&& Array.isArray(data.rows) && data.count === data.rows.length && data.count > 0
			&& data.characterCount === characters(data.rows, data.fields)) return parsed;
	} catch { /* Report the path without echoing untrusted file contents. */ }
	throw new Error(`${path.displayPath} 不是有效的网页提取记录或校验失败。`);
}

export function outputApproval(ctx: ToolContext, title: string, target: string, after: string, network = false): Pick<PreparedTool, 'approval' | 'independent'> {
	return ctx.permissions.executionMode === 'full-access' ? { independent: true } : {
		approval: { title, target, after, effects: network ? ['network', 'vault-write'] : ['vault-write'],
			reason: '仅创建所列文件，不覆盖已有内容。网页正文保留在本地。' },
	};
}

export const numberSchema = { type: 'integer', minimum: 1 };
export function characterLimits(args: Record<string, unknown>) {
	const min = integer(args.minChars, 1, 1, MAX_TEXT_BYTES);
	const max = integer(args.maxChars, MAX_TEXT_BYTES, min, MAX_TEXT_BYTES);
	return (count: number, source: string) => {
		if (count < min || count > max) throw new Error(source + ' 字数异常（' + count + '），预期 ' + min + ' 至 ' + max + '。');
	};
}

const textSchema = { type: 'string', minLength: 1 };
export const mergeTool: ToolDefinition = {
	name: 'BrowserMerge', isReadOnly: false,
	description: '合并暂存 catalogId 或 prefix/files 分项 JSON 为新 UTF-8 TXT。指定 saveTo、expectedCount，start 默认1。核对序号、来源、段数和字数。afterBatch=true 继承同轮连续成功暂存的 catalogId，范围须吻合。verifiedOutput 表示逐字回读，lastPage.outputTailMatched 表示重开末页的末段一致。',
	inputSchema: { type: 'object', required: ['saveTo'], additionalProperties: false, properties: {
		catalogId: textSchema, prefix: textSchema, files: { type: 'array', minItems: 1, maxItems: 500, items: textSchema }, saveTo: textSchema, header: textSchema,
		afterBatch: { type: 'boolean' }, start: numberSchema, expectedCount: numberSchema, paragraphsPerPage: numberSchema, minChars: numberSchema, maxChars: numberSchema,
	} },
	async prepare(input, ctx) {
		const args = fileToolInput(input, ['catalogId', 'prefix', 'files', 'saveTo', 'header', 'afterBatch', 'start', 'expectedCount', 'paragraphsPerPage', 'minChars', 'maxChars']);
		const start = integer(args.start, 1, 1, 1_000_000);
		const id = args.catalogId === undefined
			? (args.afterBatch === true ? ctx.browserBatch?.previous?.id : undefined) : requiredText(args, 'catalogId');
		const prior = previousBatch(ctx, args.afterBatch, id);
		if ([args.files, args.prefix, id].filter(v => v !== undefined).length !== 1) {
			throw new Error('暂存的 catalogId、已保存的 prefix 和 files 三选一。');
		}
		if (prior && (prior.start !== start || args.expectedCount !== prior.end - start + 1)) {
			throw new Error('合并范围必须与本轮连续暂存的起点和总数完全一致。');
		}
		let sources: (string | PageRecord)[];
		if (args.files !== undefined) {
			if (!Array.isArray(args.files) || !args.files.length || args.files.length > 500 || args.files.some(x => typeof x !== 'string' || !x.trim())) throw new Error('请指定 1 至 500 个 JSON 路径。');
			sources = args.files as string[];
		} else {
			if (args.expectedCount === undefined) throw new Error('请传 expectedCount 指定合并条数。');
			const count = integer(args.expectedCount, 1, 1, 500);
			const prefix = id ? undefined : requiredText(args, 'prefix');
			sources = Array.from({ length: count }, (_, i) => {
				if (!id) return numberedPath(prefix!, start + i);
				const record = stagedPage(ctx, id, start + i);
				if (!record) throw new Error('本任务缺少第 ' + (start + i) + ' 项暂存记录。请核对范围或用原目录补取。分项 JSON 请用 prefix。');
				return record;
			});
		}
		if (integer(args.expectedCount, sources.length, 1, 500) !== sources.length) throw new Error('提取记录数量与预期不符。');
		const paragraphs = args.paragraphsPerPage === undefined ? undefined : integer(args.paragraphsPerPage, 1, 1, 5000);
		const checkCount = characterLimits(args);
		const header = args.header === undefined ? '' : requiredText(args, 'header') + '\n';
		const output = await recordPath(ctx, requiredText(args, 'saveTo'), 'write', '.txt');
		if (output.stat) throw new Error('目标 TXT 已存在，请使用新路径。');
		return {
			...outputApproval(ctx, '合并网页提取记录', output.displayPath,
				sources.map(item => typeof item === 'string' ? item : item.sequence + ' ' + item.source).join('\n') + '\n→ ' + output.displayPath),
			async run() {
				const sections = new Map<number, string>();
				const urls = new Set<string>();
				const hashes = new Map<string, number>();
				const repeated: number[][] = [];
				let shortest = Infinity, longest = 0, fewestRows = Infinity, mostRows = 0;
				let characterCount = 0, paragraphCount = 0, bytes = 0;
				const end = start + sources.length - 1;
				let endChecksum: string | undefined;
				const times: string[] = [];
				for (const item of sources) {
					ctx.signal.throwIfAborted();
					if (id && typeof item !== 'string' && stagedPage(ctx, id, item.sequence!) !== item) throw new Error('暂存页已变化，请核实范围后重新合并。');
					const file = typeof item === 'string' ? item : '暂存第 ' + item.sequence + ' 项';
					const record = typeof item === 'string' ? await loadRecord(ctx, await recordPath(ctx, item, 'read')) : item;
					const { sequence, title, source, fields } = record;
					if (!sequence || !Number.isSafeInteger(sequence) || sequence < start || sequence >= start + sources.length
						|| sections.has(sequence) || urls.has(source)) throw new Error(`${file} 序号缺失、越界或与其他记录重复，或来源重复。`);
					const key = Object.keys(fields).find(k => fields[k] === 'textContent');
					if (!title.trim() || !key || record.rows.some(row => typeof row[key] !== 'string' || !row[key].trim())) throw new Error(`${file} 缺少标题或有效正文。`);
					// 精确匹配数按原始选择器校验。排版时只省去语义确定且与标题相同的首个标题，保留同文正文。
					if (paragraphs && record.count !== paragraphs) throw new Error(file + ' 实际段数 ' + record.count + '，要求每页 ' + paragraphs + ' 段，未合并。');
					const rows = record.firstIsHeading === true && record.rows[0]?.[key]?.trim() === title.trim() ? record.rows.slice(1) : record.rows;
					if (!rows.length) throw new Error(file + ' 只有标题，请核对正文选择器。');
					const length = rows === record.rows ? record.characterCount : characters(rows, fields);
					checkCount(length, file);
					fewestRows = Math.min(fewestRows, rows.length);
					mostRows = Math.max(mostRows, rows.length);
					const hash = textHash({ rows }, fields)!;
					const duplicate = hashes.get(hash);
					if (duplicate !== undefined) repeated.push([duplicate, sequence]);
					else hashes.set(hash, sequence);
					shortest = Math.min(shortest, length);
					longest = Math.max(longest, length);
					const section = title + '\n\n' + rows.map(row => '　　' + row[key]).join('\n');
					bytes += Buffer.byteLength(section);
					if (bytes > MAX_TEXT_BYTES) throw new Error('合并结果超过 2 MB，请分卷处理。');
					sections.set(sequence, section);
					if (sequence === end) endChecksum = record.checksum;
					urls.add(source);
					times.push(record.capturedAt);
					characterCount += length;
					paragraphCount += rows.length;
				}
				times.sort();
				const body = Array.from({ length: sources.length }, (_, i) => sections.get(start + i)).join('\n\n────────\n\n');
				const text = header + '采集时间（UTC） ' + times[0] + ' 至 ' + times[times.length - 1] + '\n\n' + body + '\n';
				checkTextSize(text);
				if (prior) previousBatch(ctx, true, id);
				await createOutput({ ...ctx, toolName: 'BrowserMerge' }, output, text);
				// 在本地回读新文件，避免模型再请求一份完整正文做相同的校验。
				const saved = await recordPath(ctx, output.requestedPath, 'read', '.txt');
				const readback = saved.absolutePath === output.absolutePath ? await readToolFile(ctx, saved) : undefined;
				if (readback !== text) {
					throw new Error('合并文件已写入，但回读结果不一致，请核对 ' + output.displayPath + '。');
				}
				// 从成品独立取末段对应的字符，避免内嵌换行被误当成段界。
				const proof = endChecksum && verifiedEnds.get(ctx.task)?.get(endChecksum);
				if (proof && fileFingerprint(readback.slice(-1 - proof.length, -1)) !== proof.hash) {
					throw new Error('合并文件已写入，但成品末段与重开的末页不一致，请核对 ' + output.displayPath + '。');
				}
				return JSON.stringify({ savedTo: output.displayPath, verifiedOutput: true, start, count: sources.length, characterCount, paragraphCount,
					...(proof && { lastPage: { sequence: end, reopened: true, outputTailMatched: true } }),
					minParagraphs: fewestRows, maxParagraphs: mostRows,
					minChars: shortest, maxChars: longest, ...(repeated.length && { duplicateCount: repeated.length, duplicateText: repeated.slice(0, 10),
						warning: '不同网址的正文完全相同。已保留各篇，请核对所列序号是否重复加载了同一页。' }), checksum: fileFingerprint(text) });
			},
		};
	},
};

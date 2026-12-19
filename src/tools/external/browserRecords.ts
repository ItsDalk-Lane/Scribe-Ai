import { Buffer } from 'node:buffer';
import type { PreparedTool, ToolContext } from '../../types';
import { checkTextSize, fileFingerprint, MAX_TEXT_BYTES, prepareFileMutation, readToolFile } from '../support/fileAccess';
import { nonEmptyText } from '../support/toolInput';
import { isSensitiveFile } from '../support/fileBackups';
import { authorizedLineRange, recheckToolPath, resolveToolPath, type ResolvedToolPath } from '../support/pathUtils';
import { defineTool, omitUnsetOptions, type InferSchema, type ToolFieldError } from '../defineTool';
import { mergeResult } from './browserResults';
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

function integerHint(min: number, max: number) {
	return `Supply an integer from ${min} to ${max}.`;
}

export const recordFieldError: ToolFieldError = (field, property) => {
	if (property?.type === 'boolean') return field + ' must be a boolean.';
	if (field === 'files') return 'Specify 1–500 JSON paths.';
	if (field === 'pages') return 'Supply 1–10 pages with URL, sequence and save path.';
	if (field === 'fields') return 'Specify the field name and extraction method.';
	if (field === 'batch') return 'Check batch catalog ID, filename prefix, start and count.';
	if (field === 'tab') return 'Tab unavailable. List current tabs with BrowserRead and retry.';
	if (field === 'selector') return 'Supply a CSS selector of 1–512 characters.';
	if (field === 'minCount') return 'minCount must be an integer from 1 to 5000, or 0 to 1000000 for counts.';
	if (field === 'stableMs') return 'Stability wait must be an integer from 0 to 10000 below the timeout.';
	if (property?.type === 'integer') {
		const maximum = property.maximum ?? (field === 'minChars' || field === 'maxChars' ? MAX_TEXT_BYTES
			: field === 'paragraphsPerPage' ? 5000 : field === 'expectedCount' ? 500 : 1_000_000);
		return integerHint(property.minimum ?? 0, maximum);
	}
	return `${field} must be nonempty text.`;
};

export function integer(value: number | undefined, fallback: number, min: number, max: number) {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(integerHint(min, max));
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
	if (prefix.length > 1_024 || /[\r\n\0]/u.test(prefix)) throw new Error('Supply a valid JSON path prefix.');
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
	if (!record.sequence || batch.records.has(key)) throw new Error('Sequence already staged. Check before proceeding.');
	const bytes = Buffer.byteLength(JSON.stringify(record));
	if (batch.records.size >= 500 || batch.bytes + bytes > 4 * MAX_TEXT_BYTES) {
		throw new Error('Staging limit reached. Merge staged pages first and save remaining JSON files with prefix.');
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

export function previousBatch(ctx: ToolContext, required: boolean | undefined, id: string | undefined) {
	if (!required) return;
	const prior = ctx.browserBatch?.previous;
	if (!prior || prior.id !== id || ctx.browserBatch?.steering?.aborted || prior.mode !== ctx.permissions.executionMode
		|| stagedPage(ctx, prior.id, prior.end)?.checksum !== prior.checksum
		|| (prior.verified && !verifiedEnds.get(ctx.task)?.has(prior.checksum))) {
		throw new Error('No immediately preceding successful staging receipt for this catalog, or task, authorization or verification changed. Check the completed range before proceeding.');
	}
	return prior;
}

export function verifyReopenedPage(ctx: ToolContext, checksum: string, saved: PageRecord | undefined, source: string, fresh: ExtractResult) {
	if (!saved || saved.checksum !== checksum || source !== saved.source || fresh.firstIsHeading !== saved.firstIsHeading
		|| textHash(fresh, saved.fields) !== textHash(saved, saved.fields)) {
		throw new Error('Reopened last page source or text differs from local record.');
	}
	const key = Object.keys(saved.fields).find(name => saved.fields[name] === 'textContent');
	const tail = key && fresh.rows.at(-1)?.[key];
	if (!tail) throw new Error('No verifiable last paragraph on the last page.');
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
		throw new Error(`Choose a regular ${extension} file with full workspace access.`);
	}
	return path;
}

// The outer tool approves the complete list of destinations before any navigation.
// Only create new files at the exact locations in that preview.
export async function createOutput(ctx: ToolContext, target: ResolvedToolPath, content: string) {
	if (target.stat) throw new Error('Target exists. Use a new path.');
	const change = await prepareFileMutation(ctx, target.requestedPath, () => content, { allowMissing: true, createAt: target.absolutePath });
	if (change.approval?.humanRequired || change.approval?.editableNote
		|| (change.approval && change.approval.target !== target.displayPath && change.approval.target !== target.absolutePath)) {
		throw new Error('Write target or approval conditions changed.');
	}
	await change.run();
}

export async function loadRecord(ctx: ToolContext, path: ResolvedToolPath): Promise<PageRecord> {
	const file = await recheckToolPath(ctx, path, 'read');
	if (authorizedLineRange(ctx, file)) throw new Error('Reading extraction records requires full file access.');
	const raw = await readToolFile(ctx, file);
	try {
		const parsed = JSON.parse(raw) as PageRecord;
		const { checksum, ...data } = parsed;
		if (checksum === fileFingerprint(JSON.stringify(data)) && typeof data.title === 'string' && typeof data.source === 'string'
			&& typeof data.capturedAt === 'string' && new Date(data.capturedAt).toISOString() === data.capturedAt
			&& Array.isArray(data.rows) && data.count === data.rows.length && data.count > 0
			&& data.characterCount === characters(data.rows, data.fields)) return parsed;
	} catch { /* Report the path without echoing untrusted file contents. */ }
	throw new Error(`${path.displayPath} is an invalid or unverified extraction record.`);
}

export function outputApproval(ctx: ToolContext, title: string, target: string, after: string, network = false): Pick<PreparedTool, 'approval' | 'independent'> {
	return ctx.permissions.executionMode === 'full-access' ? { independent: true } : {
		approval: { title, target, after, effects: network ? ['network', 'vault-write'] : ['vault-write'],
			reason: 'Create only listed files without overwriting. Web text stays local.' },
	};
}

export const textSchema = { type: 'string', minLength: 1 } as const;
export const numberSchema = { type: 'integer', minimum: 1 } as const;
const mergeInput = {
	type: 'object', required: ['saveTo'], additionalProperties: false, properties: {
		catalogId: textSchema, prefix: textSchema, files: { type: 'array', minItems: 1, maxItems: 500, items: textSchema }, saveTo: textSchema, header: textSchema,
		afterBatch: { type: 'boolean' }, start: numberSchema, expectedCount: numberSchema, paragraphsPerPage: numberSchema, minChars: numberSchema, maxChars: numberSchema,
	},
} as const;

export function characterLimits(args: Pick<InferSchema<typeof mergeInput>, 'minChars' | 'maxChars'>) {
	const min = integer(args.minChars, 1, 1, MAX_TEXT_BYTES);
	const max = integer(args.maxChars, MAX_TEXT_BYTES, min, MAX_TEXT_BYTES);
	return (count: number, source: string) => {
		if (count < min || count > max) throw new Error(source + ' unexpected character count (' + count + '), expected ' + min + ' to ' + max + '.');
	};
}

export const mergeTool = defineTool({
	name: 'BrowserMerge', isReadOnly: false,
	effects: ['history-read', 'file-read', 'file-write'],
	classify({ files, prefix }) {
		// 暂存批次来自当前任务，最终输出仍需写入文件并复读核验。
		return files || prefix !== undefined ? { parallel: false, effects: ['file-read', 'file-write'] } : { parallel: false };
	},
	description: 'Merge staged catalogId entries or JSON from prefix/files into a new UTF-8 TXT file. Set saveTo and expectedCount. The default start is 1. Check sequence, sources, paragraph and character counts. Use afterBatch=true to inherit catalogId from consecutive successful batches this turn with a matching range. verifiedOutput indicates exact readback. lastPage.outputTailMatched confirms the reopened last page ends with the same paragraph.',
	inputSchema: mergeInput,
	reportUnknownFields: true,
	fieldError: recordFieldError,
	outputSchema: mergeResult,
	asyncPreparation: true,
	adaptLegacyInput: omitUnsetOptions,
	resultError: 'browser',
	async prepare(args, ctx) {
		const start = integer(args.start, 1, 1, 1_000_000);
		const id = args.catalogId === undefined
			? (args.afterBatch === true ? ctx.browserBatch?.previous?.id : undefined) : nonEmptyText(args.catalogId, 'catalogId');
		const prior = previousBatch(ctx, args.afterBatch, id);
		if ([args.files, args.prefix, id].filter(v => v !== undefined).length !== 1) {
			throw new Error('Choose one of staged catalogId, saved prefix or files.');
		}
		if (prior && (prior.start !== start || args.expectedCount !== prior.end - start + 1)) {
			throw new Error('Range must match the start and count of consecutive pages staged this turn.');
		}
		let sources: (string | PageRecord)[];
		if (args.files !== undefined) {
			if (args.files.some(x => !x.trim())) throw new Error('Specify 1–500 JSON paths.');
			sources = args.files;
			if (integer(args.expectedCount, sources.length, 1, 500) !== sources.length) throw new Error('Unexpected extraction record count.');
		} else {
			if (args.expectedCount === undefined) throw new Error('Supply expectedCount for the merge.');
			const count = integer(args.expectedCount, 1, 1, 500);
			const prefix = args.prefix === undefined ? undefined : nonEmptyText(args.prefix, 'prefix');
			sources = Array.from({ length: count }, (_, i) => {
				if (prefix !== undefined) return numberedPath(prefix, start + i);
				const record = stagedPage(ctx, id!, start + i);
				if (!record) throw new Error('Missing staged record ' + (start + i) + '. Check the range or retrieve from the original catalog. Use prefix for JSON files.');
				return record;
			});
		}
		const paragraphs = args.paragraphsPerPage === undefined ? undefined : integer(args.paragraphsPerPage, 1, 1, 5000);
		const checkCount = characterLimits(args);
		const header = args.header === undefined ? '' : nonEmptyText(args.header, 'header') + '\n';
		const output = await recordPath(ctx, nonEmptyText(args.saveTo, 'saveTo'), 'write', '.txt');
		if (output.stat) throw new Error('Target TXT already exists. Use a new path.');
		return {
			...outputApproval(ctx, 'Merge web extraction records', output.displayPath,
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
					if (id && typeof item !== 'string' && stagedPage(ctx, id, item.sequence!) !== item) throw new Error('Staged page changed. Verify range and merge again.');
					const file = typeof item === 'string' ? item : 'Staged item ' + item.sequence + ' ';
					const record = typeof item === 'string' ? await loadRecord(ctx, await recordPath(ctx, item, 'read')) : item;
					const { sequence, title, source, fields } = record;
					if (!sequence || !Number.isSafeInteger(sequence) || sequence < start || sequence >= start + sources.length
						|| sections.has(sequence) || urls.has(source)) throw new Error(`${file} has a missing, out-of-range or duplicate sequence, or a duplicate source.`);
					const key = Object.keys(fields).find(k => fields[k] === 'textContent');
					if (!title.trim() || !key || record.rows.some(row => typeof row[key] !== 'string' || !row[key].trim())) throw new Error(`${file} lacks a title or valid text.`);
					// 精确匹配数按原始选择器校验。排版时只省去语义确定且与标题相同的首个标题，保留同文正文。
					if (paragraphs && record.count !== paragraphs) throw new Error(file + ' actual paragraphs: ' + record.count + ', expected ' + paragraphs + ' per page. Merge cancelled.');
					const rows = record.firstIsHeading === true && record.rows[0]?.[key]?.trim() === title.trim() ? record.rows.slice(1) : record.rows;
					if (!rows.length) throw new Error(file + ' contains only a title. Check the body selector.');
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
					if (bytes > MAX_TEXT_BYTES) throw new Error('Merged result exceeds 2 MB. Split into volumes.');
					sections.set(sequence, section);
					if (sequence === end) endChecksum = record.checksum;
					urls.add(source);
					times.push(record.capturedAt);
					characterCount += length;
					paragraphCount += rows.length;
				}
				times.sort();
				const body = Array.from({ length: sources.length }, (_, i) => sections.get(start + i)).join('\n\n────────\n\n');
				const text = header + 'Collected (UTC) ' + times[0] + ' to ' + times[times.length - 1] + '\n\n' + body + '\n';
				checkTextSize(text);
				if (prior) previousBatch(ctx, true, id);
				await createOutput({ ...ctx, toolName: 'BrowserMerge' }, output, text);
				// 在本地回读新文件，避免模型再请求一份完整正文做相同的校验。
				const saved = await recordPath(ctx, output.requestedPath, 'read', '.txt');
				const readback = saved.absolutePath === output.absolutePath ? await readToolFile(ctx, saved) : undefined;
				if (readback !== text) {
					throw new Error('Merged file written but verification differs. Check ' + output.displayPath + '.');
				}
				// 从成品独立取末段对应的字符，避免内嵌换行被误当成段界。
				const proof = endChecksum && verifiedEnds.get(ctx.task)?.get(endChecksum);
				if (proof && fileFingerprint(readback.slice(-1 - proof.length, -1)) !== proof.hash) {
					throw new Error('Merged file written but the final paragraph differs from the reopened page. Check ' + output.displayPath + '.');
				}
				return { savedTo: output.displayPath, verifiedOutput: true as const, start, count: sources.length, characterCount, paragraphCount,
					...(proof && { lastPage: { sequence: end, reopened: true as const, outputTailMatched: true as const } }),
					minParagraphs: fewestRows, maxParagraphs: mostRows,
					minChars: shortest, maxChars: longest, ...(repeated.length && { duplicateCount: repeated.length, duplicateText: repeated.slice(0, 10),
						warning: 'Different URLs returned identical text. All pages were retained. Check the listed sequence numbers for repeated page loads.' }), checksum: fileFingerprint(text) };
			},
		};
	},
	render: result => JSON.stringify(result),
});

import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { PreparedTool, ToolContext } from '../../types';
import { checkTextSize, fileToolInput, requiredText } from '../support/fileAccess';
import type { ResolvedToolPath } from '../support/pathUtils';
import { browserUrl, runInViewer, sourceUrl, viewerDeadline, type Guest } from './browserHost';
import { catalogPages, rememberCatalog } from './browserCatalog';
import type { ExtractResult } from './browserPage';
import { characterLimits, createOutput, discardStagedPage, forgetRecheck, integer, numberSchema, loadRecord, outputApproval, pageRecord, previousBatch, receipt, recordPath, stagedPage, stagePage, verifyReopenedPage, type Extraction, type PageInfo } from './browserRecords';

const text = { type: 'string', minLength: 1 };
const flag = { type: 'boolean' };
const fieldNames = ['textContent', 'href', 'title', 'alt', 'aria-label'];
const metadata = { saveTo: text, sequence: { type: 'integer', minimum: 1 }, title: text };
export const extractSchema = {
	type: 'object', required: ['tab', 'selector'], additionalProperties: false, properties: {
		tab: text, selector: { ...text, maxLength: 512 }, fields: { type: 'object', additionalProperties: { type: 'string', enum: fieldNames } },
		trim: flag, countOnly: flag, summaryOnly: flag, ...metadata,
		offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 5000 },
		catalog: flag, afterBatch: flag, verifyLast: { ...flag, description: '用户要求重开末页复核时，在最后一次批量保存同时设为 true。仅配合 batch 或 pages。' }, minChars: numberSchema, maxChars: numberSchema,
		batch: { type: 'object', additionalProperties: false, properties: {
			catalogId: text, prefix: text, start: { type: 'integer', minimum: 1 }, count: { type: 'integer', minimum: 1, maximum: 10 },
		} },
		paragraphsPerPage: { type: 'integer', minimum: 1, maximum: 5000 }, minCount: { type: 'integer', minimum: 0 }, stableMs: { type: 'integer', minimum: 0, maximum: 10000 },
		timeoutMs: { type: 'integer', minimum: 100, maximum: 60000 }, retries: { type: 'integer', minimum: 0, maximum: 3 },
		pages: { type: 'array', minItems: 1, maxItems: 10, items: {
			type: 'object', required: ['url', 'saveTo', 'sequence'], additionalProperties: false, properties: { url: text, ...metadata },
		} },
	},
};
export const extractDescription = '用 CSS selector 提取已授权主页面的可见元素。默认 trim 和 textContent，fields 如 {"text":"textContent","url":"href"}。'
	+ 'countOnly 计数，offset/limit 预览，minCount 最少匹配，paragraphsPerPage 确切段数，minChars/maxChars 每页字数，stableMs 等稳定，timeoutMs 默认5000，retries 重试。'
	+ '单页 JSON 用 saveTo。无目录编号时用链接选择器和 catalog=true。batch={catalogId,start,count} 同源顺序提取，每批1至10页，序号从1起，自动带标题，selector 只选正文。'
	+ '默认暂存后用 BrowserMerge 写 TXT。同轮顺列时续批及合并传 afterBatch=true 继承 catalogId。分项 JSON 用 batch.prefix 如 资料/页- 或 pages 逐项给网址和路径。verifyLast 重开末页比对。';

interface Job {
	url?: string;
	output?: ResolvedToolPath;
	info: PageInfo;
}
export interface ExtractTarget {
	guest: Guest;
	origin: string;
	page: string;
	location: string;
	source: (raw: string) => string;
}

function queryFields(input: unknown): Extraction['fields'] {
	if (input === undefined) return { text: 'textContent' };
	if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('请指定字段名与提取方式。');
	const entries = Object.entries(input);
	if (!entries.length || entries.length > fieldNames.length || new Set(Object.values(input)).size !== entries.length
		|| entries.some(([key, field]) => !/^[a-zA-Z][\w-]{0,39}$/u.test(key) || typeof field !== 'string' || !fieldNames.includes(field))) {
		throw new Error('字段名须以英文字母开头，每种提取方式只能使用一次。');
	}
	return input as Extraction['fields'];
}

async function readStable(target: ExtractTarget, query: Extraction, countOnly: boolean, min: number, stable: number, timeout: number, retries: number, signal: AbortSignal,
	window?: { offset: number; limit: number }) {
	const { guest, page, origin, location } = target;
	const fields = Object.keys(query.fields);
	const textKey = fields.length === 1 && query.fields[fields[0]!] === 'textContent' ? fields[0] : undefined;
	for (let attempt = 0; attempt <= retries; attempt++) {
		const { signal: scoped, clear } = viewerDeadline(signal, timeout);
		let since = 0, previous: ExtractResult | undefined;
		try {
			for (;;) {
				if (guest.getURL() !== location) throw new Error('标签已跳转，请重新读取。');
				const result = await runInViewer(guest, { kind: 'extract', origin, page, location, ...query, ...window, countOnly }, scoped) as ExtractResult;
				if (guest.getURL() !== location) throw new Error('提取期间页面已跳转。');
				if (result.count < min || (textKey && result.rows.some(row => !row[textKey]?.trim()))) previous = undefined;
				else {
					if (previous?.count !== result.count || previous.total !== result.total || !isDeepStrictEqual(previous.rows, result.rows)
						|| previous.firstIsHeading !== result.firstIsHeading
						|| !isDeepStrictEqual(previous.groupHeadings, result.groupHeadings) || previous.moreHeadings !== result.moreHeadings) {
						since = Date.now();
						previous = result;
					}
					if (Date.now() - since >= stable) return result;
				}
				await delay(100, undefined, { signal: scoped });
			}
		} catch (error) {
			signal.throwIfAborted();
			if (!scoped.aborted) throw error;
		} finally { clear(); }
	}
	throw new Error('等待匹配元素超时，请核对页面、选择器和最低数量。');
}

type Visit = (url?: string, reopen?: boolean) => Promise<ExtractTarget>;
type ExtractRun = (visit: Visit) => Promise<string | { content: string; isError: true }>;

export async function prepareExtraction(args: Record<string, unknown>, ctx: ToolContext, origin: string,
	withTab: (run: ExtractRun) => ReturnType<PreparedTool['run']>,
): Promise<PreparedTool> {
	const selector = requiredText(args, 'selector');
	if (selector.length > 512) throw new Error('CSS 选择器最多 512 字。');
	for (const key of ['countOnly', 'trim', 'summaryOnly', 'catalog', 'verifyLast']) if (args[key] !== undefined && typeof args[key] !== 'boolean') throw new Error(`${key} 必须为布尔值。`);
	const countOnly = args.countOnly === true;
	const catalog = args.catalog === true;
	if (args.batch !== undefined && args.pages !== undefined) throw new Error('batch 和 pages 只能选一种。');
	const selection = args.batch === undefined ? undefined : catalogPages(ctx.task, origin, args.batch,
		args.afterBatch === true ? ctx.browserBatch?.previous?.id : undefined);
	const stageId = selection?.stageId;
	const pages = selection?.pages ?? args.pages;
	const batch = pages !== undefined;
	const windowed = args.offset !== undefined || args.limit !== undefined;
	if (catalog && args.saveTo !== undefined) throw new Error('catalog 只生成本轮目录编号。请在目录页省略 saveTo，之后用 batch 暂存，需要分项 JSON 时再加 prefix。');
	if ((windowed || catalog) && (batch || countOnly || args.saveTo !== undefined)) throw new Error('offset、limit 和 catalog 只用于预览或选取目录，不能与写入或计数混用。');
	if (args.verifyLast && !batch) throw new Error('复核时复用最后一次 BrowserExtract 的 tab、selector 和原 batch 或 pages，加 verifyLast=true，省略 saveTo。已核对的文件会跳过，只有末页重开。');
	const window = windowed ? { offset: integer(args.offset, 0, 0, 1_000_000), limit: integer(args.limit, catalog ? 500 : 5000, 1, catalog ? 500 : 5000) } : undefined;
	const fields = catalog && args.fields === undefined ? { text: 'textContent', url: 'href' } as const : queryFields(args.fields);
	const query = { selector, fields, trim: args.trim !== false, ...(catalog && { catalog }) };
	if (args.verifyLast && !Object.values(fields).includes('textContent')) throw new Error('复核正文需要 textContent 字段。');
	const timeout = integer(args.timeoutMs, 5000, 100, 60000);
	const stable = integer(args.stableMs, (batch || catalog) && timeout > 500 ? 300 : 0, 0, Math.min(10000, timeout - 1));
	const expected = args.paragraphsPerPage === undefined ? undefined : integer(args.paragraphsPerPage, 1, 1, 5000);
	const checkCount = args.minChars !== undefined || args.maxChars !== undefined ? characterLimits(args) : undefined;
	if ((expected || checkCount) && (catalog || countOnly || windowed || !Object.values(query.fields).includes('textContent'))) {
		throw new Error('paragraphsPerPage 和字数校验用于完整正文选择器，不能和目录、计数或分页合用。');
	}
	const minimum = integer(args.minCount, countOnly ? 0 : 1, countOnly ? 0 : 1, countOnly ? 1_000_000 : 5000);
	if (expected && minimum > expected) throw new Error('minCount 不能大于 paragraphsPerPage。');
	const min = expected ?? minimum;
	const retries = integer(args.retries, 0, 0, 3);
	if (window && min > window.limit) throw new Error('minCount 不能超过所选 limit。');
	if (batch && (!Array.isArray(pages) || !pages.length || pages.length > 10)) throw new Error('pages 需提供 1 至 10 组网址、序号和保存路径。');
	if (batch && (args.saveTo !== undefined || args.sequence !== undefined)) throw new Error(args.batch
		? '使用 batch 时省略外层 saveTo 和 sequence。把目录和文件名前缀一起写入 batch.prefix，如 资料/页-，序号用 batch.start。'
		: '请把 saveTo 和 sequence 分别放在 pages 的每个条目内，省略同名外层字段。');
	const batchTitle = batch && args.title !== undefined ? requiredText(args, 'title') : '';
	if (batchTitle.length > 120 || /[\r\n]/u.test(batchTitle)) throw new Error('批次标题限 120 字且不可换行。');
	if (countOnly && (batch || args.saveTo !== undefined)) throw new Error('计数模式不能写入文件。');
	const jobs: Job[] = [];
	for (const item of batch ? pages as unknown[] : [args]) {
		const data = batch ? fileToolInput(item, ['url', ...Object.keys(metadata)]) : args;
		const info: PageInfo = {};
		if (batch && data.sequence === undefined) throw new Error('批量提取请指定序号。');
		if (data.sequence !== undefined) info.sequence = integer(data.sequence, 1, 1, 1_000_000);
		if (data.title !== undefined) {
			info.title = requiredText(data, 'title');
			if (info.title.length > 300 || /[\r\n]/u.test(info.title)) throw new Error('请提供 300 字以内的单行标题。');
		}
		const url = batch ? browserUrl(requiredText(data, 'url')) : undefined;
		if (batch && (!url || url.origin !== origin || url.href.length > 8192 || url.href !== sourceUrl(url.href))) {
			throw new Error('批量网址须与当前标签同源，且不能包含敏感参数。');
		}
		const output = !stageId && (batch || data.saveTo !== undefined) ? await recordPath(ctx, requiredText(data, 'saveTo'), 'write') : undefined;
		if (jobs.some(j => j.info.sequence === info.sequence || j.url === url?.href || (output && j.output?.absolutePath === output.absolutePath))) throw new Error('批次内的序号、网址和路径不能重复。');
		jobs.push({ url: url?.href, output, info });
	}
	const prior = previousBatch(ctx, args.afterBatch, stageId);
	const profile = stageId && ctx.browserBatch ? JSON.stringify([args.tab, query, min, expected, args.minChars, args.maxChars]) : '';
	if (prior && (jobs[0]!.info.sequence !== prior.end + 1 || profile !== prior.profile)) {
		throw new Error('续批需使用相同标签、选择器和取证要求，并从前一批的下一项开始。');
	}
	const first = jobs[0]!.output;
	const preview = jobs.map(job => (job.url ?? origin) + (job.output ? ' → ' + job.output.displayPath : '')).join('\n');
	const details = JSON.stringify({ ...query, paragraphsPerPage: expected, minChars: args.minChars, maxChars: args.maxChars, ...(batchTitle && { batchTitle }) })
		+ '\n' + preview + (args.verifyLast ? '\n重新访问末页并比对正文。' : '');
	const consent: Pick<PreparedTool, 'approval' | 'independent'> = first ? outputApproval(ctx, '提取网页并保存 JSON', first.displayPath, details, batch)
		: stageId && ctx.permissions.executionMode !== 'full-access'
			? { approval: { kind: 'browser', title: '批量读取网页', target: origin, after: details, reason: '只在本任务中暂存，写入文件另行核对。' } }
			: { independent: true };
	return {
		...consent,
		run: () => withTab(async visit => {
			type Completed = ReturnType<typeof receipt> & { savedTo?: string; skipped?: boolean };
			const completed: Completed[] = [];
			const summaryRows = () => args.batch === undefined ? completed : completed.map(({ sequence, title, count, characterCount, skipped }) =>
				({ sequence, title: title.length > 80 ? title.slice(0, 79) + '…' : title, count, characterCount, skipped }));
			for (const { url, output, info } of jobs) {
				try {
					ctx.signal.throwIfAborted();
					if (prior) previousBatch(ctx, true, stageId);
					if (output?.stat && !url) throw new Error('目标文件已存在，请使用新路径。');
					const saved = stageId ? stagedPage(ctx, stageId, info.sequence!) : output?.stat ? await loadRecord(ctx, output) : undefined;
					if (saved) {
						if (saved.source !== url || saved.sequence !== info.sequence || (info.title && saved.title !== info.title)
							|| saved.selector !== selector || saved.trim !== query.trim || !isDeepStrictEqual(saved.fields, query.fields) || saved.count < min || (expected && saved.count !== expected)) {
							throw new Error(stageId ? '暂存页与当前提取参数不一致，未覆盖。请核对原参数或用新前缀保存。' : '已有文件与提取任务不一致，未覆盖。');
						}
						checkCount?.(saved.characterCount, output?.displayPath ?? '暂存页');
						completed.push({ ...receipt(saved), savedTo: output?.displayPath, skipped: true });
						continue;
					}
					const target = await visit(url);
					const result = await readStable(target, query, countOnly, min, stable, timeout, retries, ctx.signal, window);
					if (expected && result.count !== expected) throw new Error('实际段数 ' + result.count + '，要求每页 ' + expected + ' 段，未保存该页。请核对正文选择器。');
					const source = target.source(target.location);
					if (countOnly) return JSON.stringify({ source, count: result.count });
					if (catalog) return JSON.stringify(rememberCatalog(ctx.task, origin, source, result, query.fields));
					for (const [key, field] of Object.entries(query.fields)) {
						if (field === 'href') for (const row of result.rows) if (row[key]) row[key] = target.source(row[key]);
					}
					const record = pageRecord(query, result, source, info);
					checkCount?.(record.characterCount, output?.displayPath ?? '当前页面');
					const content = JSON.stringify(record, null, 2);
					checkTextSize(content);
					if (output) await createOutput({ ...ctx, toolName: 'BrowserExtract' }, output, content);
					if (stageId) stagePage(ctx, stageId, record);
					const summary = { ...receipt(record), savedTo: output?.displayPath };
					if (!batch) {
						if (output || args.summaryOnly) return JSON.stringify({ ...summary, total: result.total, nextOffset: result.nextOffset });
						if (content.length > 45000) throw new Error('结果过长，请用 offset 和 limit 预览、catalog 取目录或 saveTo 直接保存。');
						return JSON.stringify(record);
					}
					completed.push(summary);
				} catch (error) {
					ctx.signal.throwIfAborted();
					if (!batch) throw error;
					return { content: JSON.stringify({ ...(stageId && { staged: true, catalogId: stageId }), completed: summaryRows(), failed: info.sequence, error: error instanceof Error ? error.message : String(error) }), isError: true };
				}
			}
			if (args.verifyLast) {
				const last = completed.at(-1)!;
				forgetRecheck(ctx, last.checksum);
				try {
					if (prior) previousBatch(ctx, true, stageId);
					const target = await visit(jobs.at(-1)!.url, true);
					const check = await readStable(target, query, false, min, stable, timeout, retries, ctx.signal);
					const saved = stageId ? stagedPage(ctx, stageId, last.sequence!) : await loadRecord(ctx, await recordPath(ctx, last.savedTo!, 'read'));
					verifyReopenedPage(ctx, last.checksum, saved, target.source(target.location), check);
				} catch (error) {
					if (stageId) {
						discardStagedPage(ctx, stageId, last.sequence!, last.checksum);
						completed.pop();
					}
					ctx.signal.throwIfAborted();
					return { content: JSON.stringify({ ...(stageId && { staged: true, catalogId: stageId }), completed: summaryRows(), failed: last.sequence, verifiedLast: false,
						error: error instanceof Error ? error.message : String(error) }), isError: true };
				}
			}
			const firstPage = completed[0];
			if (stageId && ctx.browserBatch) {
				const last = completed.at(-1)!;
				ctx.browserBatch.completed = { id: stageId, start: prior?.start ?? firstPage!.sequence!, end: last.sequence!,
					checksum: last.checksum, verified: args.verifyLast === true, mode: ctx.permissions.executionMode, profile };
			}
			if (stageId) return JSON.stringify({ staged: true, catalogId: stageId, start: firstPage?.sequence, count: completed.length,
				paragraphs: completed.map(row => row.count), chars: completed.map(row => row.characterCount),
				reused: completed.filter(row => row.skipped).length, verifiedLast: args.verifyLast === true ? true : null });
			return JSON.stringify({ completed: summaryRows(),
				...(args.batch !== undefined && firstPage && { firstFile: firstPage.savedTo, firstSource: firstPage.source }),
				...(args.verifyLast ? { verifiedLast: true } : { verifiedLast: null,
					recheck: '如需重开本批末页，原参数加 verifyLast=true 再调用一次。已有文件核对后跳过。' }) });
		}),
	};
}

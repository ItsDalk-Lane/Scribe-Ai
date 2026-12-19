import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { PreparedTool, ToolContext } from '../../types';
import { isPlainObject, omitUnsetItemOptions, omitUnsetOptions, type InferSchema, type ToolOperation } from '../defineTool';
import { presentFields, type ExtractionResult } from './browserResults';
import { checkTextSize } from '../support/fileAccess';
import { nonEmptyText } from '../support/toolInput';
import type { ResolvedToolPath } from '../support/pathUtils';
import { browserUrl, runInViewer, sourceUrl, viewerDeadline, type Guest } from './browserHost';
import { catalogBatchSchema, catalogPages, rememberCatalog } from './browserCatalog';
import type { ExtractResult } from './browserPage';
import { characterLimits, createOutput, discardStagedPage, forgetRecheck, integer, numberSchema, loadRecord, outputApproval, pageRecord, previousBatch, receipt, recordPath, stagedPage, stagePage, textSchema, verifyReopenedPage, type Extraction, type PageInfo } from './browserRecords';

const flag = { type: 'boolean' } as const;
const fieldNames = ['textContent', 'href', 'title', 'alt', 'aria-label'] as const;
const metadata = { saveTo: textSchema, sequence: numberSchema, title: textSchema } as const;
export const extractSchema = {
	type: 'object', required: ['tab', 'selector'], additionalProperties: false, properties: {
		tab: textSchema, selector: { ...textSchema, maxLength: 512 }, fields: { type: 'object', additionalProperties: { type: 'string', enum: fieldNames } },
		trim: flag, countOnly: flag, summaryOnly: flag, ...metadata,
		offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 5000 },
		catalog: flag, afterBatch: flag, verifyLast: { ...flag, description: 'Set on the final batch or pages save only when the user asks to reopen and verify the last page.' }, minChars: numberSchema, maxChars: numberSchema,
		batch: catalogBatchSchema,
		paragraphsPerPage: { type: 'integer', minimum: 1, maximum: 5000 }, minCount: { type: 'integer', minimum: 0 }, stableMs: { type: 'integer', minimum: 0, maximum: 10000 },
		timeoutMs: { type: 'integer', minimum: 100, maximum: 60000 }, retries: { type: 'integer', minimum: 0, maximum: 3 },
		pages: { type: 'array', minItems: 1, maxItems: 10, items: {
			type: 'object', required: ['url', 'saveTo', 'sequence'], additionalProperties: false, properties: { url: textSchema, ...metadata },
		} },
	},
} as const;

type ExtractInput = InferSchema<typeof extractSchema>;
const batchFields = Object.keys(catalogBatchSchema.properties);
const pageFields = Object.keys(extractSchema.properties.pages.items.properties);
export function adaptExtractInput(input: Readonly<Record<string, unknown>>, fields: readonly string[]) {
	const args = omitUnsetOptions(input, fields);
	if (isPlainObject(args.batch)) args.batch = omitUnsetOptions(args.batch, batchFields);
	return omitUnsetItemOptions(args, 'pages', pageFields);
}

export const extractDescription = 'Extract visible elements from the authorized main page with a CSS selector. Defaults to trimmed textContent. Example fields are {"text":"textContent","url":"href"}. '
	+ 'Use countOnly to count, offset/limit to preview, minCount for minimum matches, paragraphsPerPage for an exact count, and minChars/maxChars for per-page length. Wait for stability with stableMs. Set timeoutMs (default 5000) and retries as needed. '
	+ 'Save one page as JSON with saveTo. To get a catalog ID, select links with catalog=true. Use batch={catalogId,start,count} for 1–10 consecutive same-origin pages starting at index 1 or later. Titles are automatic, so select only the body. '
	+ 'Pages are staged by default for BrowserMerge to write TXT. For consecutive batches and merging in this turn, set afterBatch=true to reuse catalogId. For individual JSON files use batch.prefix such as docs/page- or give each URL and path in pages. Use verifyLast to reopen and compare the last page.';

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

function queryFields(input: ExtractInput['fields']): Extraction['fields'] {
	if (input === undefined) return { text: 'textContent' };
	const entries = Object.entries(input);
	if (!entries.length || entries.length > fieldNames.length || new Set(Object.values(input)).size !== entries.length
		|| entries.some(([key]) => !/^[a-zA-Z][\w-]{0,39}$/u.test(key))) {
		throw new Error('Field names must start with a Latin letter. Use each extraction method once.');
	}
	return input;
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
				if (guest.getURL() !== location) throw new Error('Tab navigated. Read it again.');
				const result = await runInViewer(guest, { kind: 'extract', origin, page, location, ...query, ...window, countOnly }, scoped) as ExtractResult;
				if (guest.getURL() !== location) throw new Error('Page navigated during extraction.');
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
	throw new Error('Timed out waiting for matches. Check the page, selector and minimum count.');
}

type Visit = (url?: string, reopen?: boolean) => Promise<ExtractTarget>;
type ExtractRun = (visit: Visit) => Promise<ExtractionResult>;

export async function prepareExtraction(args: ExtractInput, ctx: ToolContext, origin: string,
	withTab: (run: ExtractRun) => Promise<ExtractionResult>,
): Promise<ToolOperation<ExtractionResult>> {
	const selector = nonEmptyText(args.selector, 'selector');
	if (selector.length > 512) throw new Error('CSS selector limit: 512 characters.');
	const countOnly = args.countOnly === true;
	const catalog = args.catalog === true;
	if (args.batch !== undefined && args.pages !== undefined) throw new Error('Choose batch or pages.');
	const selection = args.batch === undefined ? undefined : catalogPages(ctx.task, origin, args.batch,
		args.afterBatch === true ? ctx.browserBatch?.previous?.id : undefined);
	const stageId = selection?.stageId;
	const pages = selection?.pages ?? args.pages;
	const batch = pages !== undefined;
	const windowed = args.offset !== undefined || args.limit !== undefined;
	if (catalog && args.saveTo !== undefined) throw new Error('catalog only returns a catalog ID for this turn. Omit saveTo on the catalog page. Use batch to stage pages and prefix for individual JSON files.');
	if ((windowed || catalog) && (batch || countOnly || args.saveTo !== undefined)) throw new Error('Use offset, limit and catalog only for previews or catalog selection, never with writing or counting.');
	if (args.verifyLast && !batch) throw new Error('Repeat the last BrowserExtract tab, selector and original batch or pages with verifyLast=true and no saveTo. Verified files are skipped. Only the last page reopens.');
	const window = windowed ? { offset: integer(args.offset, 0, 0, 1_000_000), limit: catalog ? integer(args.limit, 500, 1, 500) : args.limit ?? 5000 } : undefined;
	const fields = catalog && args.fields === undefined ? { text: 'textContent', url: 'href' } as const : queryFields(args.fields);
	const query = { selector, fields, trim: args.trim !== false, ...(catalog && { catalog }) };
	if (args.verifyLast && !Object.values(fields).includes('textContent')) throw new Error('Verification requires textContent.');
	const timeout = args.timeoutMs ?? 5000;
	const stable = integer(args.stableMs, (batch || catalog) && timeout > 500 ? 300 : 0, 0, Math.min(10000, timeout - 1));
	const expected = args.paragraphsPerPage;
	const checkCount = args.minChars !== undefined || args.maxChars !== undefined ? characterLimits(args) : undefined;
	if ((expected || checkCount) && (catalog || countOnly || windowed || !Object.values(query.fields).includes('textContent'))) {
		throw new Error('Use paragraphsPerPage and character checks for a full body selector without catalog, count or pagination.');
	}
	const minimum = integer(args.minCount, countOnly ? 0 : 1, countOnly ? 0 : 1, countOnly ? 1_000_000 : 5000);
	if (expected && minimum > expected) throw new Error('minCount cannot exceed paragraphsPerPage.');
	const min = expected ?? minimum;
	const retries = args.retries ?? 0;
	if (window && min > window.limit) throw new Error('minCount cannot exceed limit.');
	if (batch && (args.saveTo !== undefined || args.sequence !== undefined)) throw new Error(args.batch
		? 'With batch, omit outer saveTo and sequence. Put the directory and filename prefix in batch.prefix, e.g. notes/page-, and the first number in batch.start.'
		: 'Put saveTo and sequence inside each pages entry and omit their outer counterparts.');
	const batchTitle = batch && args.title !== undefined ? nonEmptyText(args.title, 'title') : '';
	if (batchTitle.length > 120 || /[\r\n]/u.test(batchTitle)) throw new Error('Batch titles must fit one line and 120 characters.');
	if (countOnly && (batch || args.saveTo !== undefined)) throw new Error('Count mode cannot write files.');
	const jobs: Job[] = [];
	for (const data of pages ?? [args]) {
		const info: PageInfo = {};
		if (data.sequence !== undefined) info.sequence = integer(data.sequence, 1, 1, 1_000_000);
		if (data.title !== undefined) {
			info.title = nonEmptyText(data.title, 'title');
			if (info.title.length > 300 || /[\r\n]/u.test(info.title)) throw new Error('Supply a one-line title of at most 300 characters.');
		}
		const url = 'url' in data ? browserUrl(nonEmptyText(data.url, 'url')) : undefined;
		if ('url' in data && (!url || url.origin !== origin || url.href.length > 8192 || url.href !== sourceUrl(url.href))) {
			throw new Error('Batch URLs must share the tab origin and exclude sensitive parameters.');
		}
		const output = !stageId && data.saveTo !== undefined ? await recordPath(ctx, nonEmptyText(data.saveTo, 'saveTo'), 'write') : undefined;
		if (jobs.some(j => j.info.sequence === info.sequence || j.url === url?.href || (output && j.output?.absolutePath === output.absolutePath))) throw new Error('Sequence numbers, URLs and paths must be unique within the batch.');
		jobs.push({ url: url?.href, output, info });
	}
	const prior = previousBatch(ctx, args.afterBatch, stageId);
	const profile = stageId && ctx.browserBatch ? JSON.stringify([args.tab, query, min, expected, args.minChars, args.maxChars]) : '';
	if (prior && (jobs[0]!.info.sequence !== prior.end + 1 || profile !== prior.profile)) {
		throw new Error('Continue with the same tab, selector and evidence requirements starting immediately after the prior batch.');
	}
	const first = jobs[0]!.output;
	const preview = jobs.map(job => (job.url ?? origin) + (job.output ? ' → ' + job.output.displayPath : '')).join('\n');
	const details = JSON.stringify({ ...query, paragraphsPerPage: expected, minChars: args.minChars, maxChars: args.maxChars, ...(batchTitle && { batchTitle }) })
		+ '\n' + preview + (args.verifyLast ? '\nRevisit the last page and compare its text.' : '');
	const consent: Pick<PreparedTool, 'approval' | 'independent'> = first ? outputApproval(ctx, 'Extract page and save JSON', first.displayPath, details, batch)
		: stageId && ctx.permissions.executionMode !== 'full-access'
			? { approval: { kind: 'browser', title: 'Read web pages in a batch', target: origin, after: details, reason: 'Staged for this task only. Writing files requires a separate check.' } }
			: { independent: true };
	return {
		...consent,
		run: () => withTab(async visit => {
			type Completed = ReturnType<typeof receipt> & { savedTo?: string; skipped?: boolean };
			const completed: Completed[] = [];
			const summaryRows = () => args.batch === undefined ? completed : completed.map(({ sequence, title, count, characterCount, skipped }) =>
				presentFields({ sequence, title: title.length > 80 ? title.slice(0, 79) + '…' : title, count, characterCount, skipped }));
			for (const { url, output, info } of jobs) {
				try {
					ctx.signal.throwIfAborted();
					if (prior) previousBatch(ctx, true, stageId);
					if (output?.stat && !url) throw new Error('Target exists. Use a new path.');
					const saved = stageId ? stagedPage(ctx, stageId, info.sequence!) : output?.stat ? await loadRecord(ctx, output) : undefined;
					if (saved) {
						if (saved.source !== url || saved.sequence !== info.sequence || (info.title && saved.title !== info.title)
							|| saved.selector !== selector || saved.trim !== query.trim || !isDeepStrictEqual(saved.fields, query.fields) || saved.count < min || (expected && saved.count !== expected)) {
							throw new Error(stageId ? 'Staged page does not match these parameters. Nothing overwritten. Check parameters or use a new prefix.' : 'Existing file does not match extraction. Nothing overwritten.');
						}
						checkCount?.(saved.characterCount, output?.displayPath ?? 'Staged page');
						completed.push(presentFields({ ...receipt(saved), savedTo: output?.displayPath, skipped: true }));
						continue;
					}
					const target = await visit(url);
					const result = await readStable(target, query, countOnly, min, stable, timeout, retries, ctx.signal, window);
					if (expected && result.count !== expected) throw new Error('Paragraphs found: ' + result.count + '. Expected ' + expected + ' per page. Page not saved. Check the body selector.');
					const source = target.source(target.location);
					if (countOnly) return { source, count: result.count };
					if (catalog) return presentFields(rememberCatalog(ctx.task, origin, source, result, query.fields));
					for (const [key, field] of Object.entries(query.fields)) {
						if (field === 'href') for (const row of result.rows) if (row[key]) row[key] = target.source(row[key]);
					}
					const record = pageRecord(query, result, source, info);
					checkCount?.(record.characterCount, output?.displayPath ?? 'Current page');
					const content = JSON.stringify(record, null, 2);
					checkTextSize(content);
					if (output) await createOutput({ ...ctx, toolName: 'BrowserExtract' }, output, content);
					if (stageId) stagePage(ctx, stageId, record);
					const summary = presentFields({ ...receipt(record), savedTo: output?.displayPath });
					if (!batch) {
						if (output || args.summaryOnly) return presentFields({ ...summary, total: result.total, nextOffset: result.nextOffset });
						if (content.length > 45000) throw new Error('Output too long. Preview with offset and limit, get a catalog or save directly with saveTo.');
						return record;
					}
					completed.push(summary);
				} catch (error) {
					ctx.signal.throwIfAborted();
					if (!batch) throw error;
					return { ...(stageId && { staged: true as const, catalogId: stageId }), completed: summaryRows(), failed: info.sequence!, error: error instanceof Error ? error.message : String(error) };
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
					return { ...(stageId && { staged: true as const, catalogId: stageId }), completed: summaryRows(), failed: last.sequence!, verifiedLast: false as const,
						error: error instanceof Error ? error.message : String(error) };
				}
			}
			const firstPage = completed[0];
			if (stageId && ctx.browserBatch) {
				const last = completed.at(-1)!;
				ctx.browserBatch.completed = { id: stageId, start: prior?.start ?? firstPage!.sequence!, end: last.sequence!,
					checksum: last.checksum, verified: args.verifyLast === true, mode: ctx.permissions.executionMode, profile };
			}
			if (stageId) return { staged: true as const, catalogId: stageId, start: firstPage!.sequence!, count: completed.length,
				paragraphs: completed.map(row => row.count), chars: completed.map(row => row.characterCount),
				reused: completed.filter(row => row.skipped).length, verifiedLast: args.verifyLast === true ? true : null };
			return { completed: summaryRows(),
				...(args.batch !== undefined && firstPage && { firstFile: firstPage.savedTo, firstSource: firstPage.source }),
				...(args.verifyLast ? { verifiedLast: true } : { verifiedLast: null,
					recheck: 'To reopen the last page, repeat the call with verifyLast=true. Existing files are verified and skipped.' }) };
		}),
	};
}

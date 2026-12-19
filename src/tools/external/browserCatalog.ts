import type { Task } from '../../types';
import type { InferSchema } from '../defineTool';
import { fileFingerprint } from '../support/fileAccess';
import { nonEmptyText } from '../support/toolInput';
import { browserUrl, sourceUrl } from './browserHost';
import type { BrowserSnapshot, ExtractResult } from './browserPage';
import { integer, numberSchema, numberedPath, textSchema, type Extraction } from './browserRecords';

export const catalogBatchSchema = {
	type: 'object', additionalProperties: false, properties: {
		catalogId: textSchema, prefix: textSchema, start: numberSchema, count: { type: 'integer', minimum: 1, maximum: 10 },
	},
} as const;

interface Entry { url: string; title: string }
interface Catalog { origin: string; links: Entry[] }

// 目录仅限本次任务，不使用网页提供的标题或 URL 来构造本地路径。
const catalogs = new WeakMap<Task, Map<string, Catalog>>();

export function rememberCatalog(task: Task, origin: string, source: string, result: ExtractResult, fields: Extraction['fields']) {
	const urlKey = Object.keys(fields).find(key => fields[key] === 'href');
	const labelKey = Object.keys(fields).find(key => fields[key] === 'textContent');
	if (!urlKey || !labelKey || !result.rows.length || result.rows.length > 500) throw new Error('Catalog requires 1–500 visible entries with text and links.');
	const seen = new Set<string>();
	const links = result.rows.map((row, index) => {
		const url = browserUrl(row[urlKey]);
		const title = row[labelKey]?.replace(/\s+/gu, ' ').trim();
		if (!url || url.origin !== origin || url.href.length > 8192 || url.href !== sourceUrl(url.href)
			|| !title || title.length > 300 || seen.has(url.href)) {
			throw new Error('Catalog entry ' + (index + 1) + ' has no valid title or its URL is cross-site, repeated, too long or sensitive. Narrow selector or range.');
		}
		seen.add(url.href);
		return { url: url.href, title };
	});
	const content = JSON.stringify({ source, links });
	if (content.length > 256_000) throw new Error('Catalog too large. Reduce limit.');
	const catalogId = 'c-' + fileFingerprint(content).slice(0, 16);
	const store = catalogs.get(task) ?? new Map<string, Catalog>();
	store.delete(catalogId);
	if (store.size >= 4) store.delete(store.keys().next().value!);
	store.set(catalogId, { origin, links });
	catalogs.set(task, store);
	return { catalogId, source, count: links.length, total: result.total, nextOffset: result.nextOffset,
		groupHeadings: result.groupHeadings, moreHeadings: result.moreHeadings,
		first: links[0], ...(links.length > 1 && { last: links.at(-1) }) };
}

export function catalogPages(task: Task, origin: string, args: InferSchema<typeof catalogBatchSchema>, priorId?: string) {
	const catalogId = nonEmptyText(args.catalogId ?? priorId, 'catalogId');
	const catalog = catalogs.get(task)?.get(catalogId);
	if (!catalog || catalog.origin !== origin) throw new Error('Missing, expired or cross-origin catalog. Read the catalog again.');
	const prefix = args.prefix === undefined ? undefined : nonEmptyText(args.prefix, 'prefix');
	const start = integer(args.start, 1, 1, catalog.links.length);
	const count = args.count ?? Math.min(10, catalog.links.length - start + 1);
	if (start + count - 1 > catalog.links.length) throw new Error('Batch outside catalog range.');
	const pages = catalog.links.slice(start - 1, start - 1 + count).map(({ title, url }, i) =>
		({ title, url, sequence: start + i, ...(prefix && { saveTo: numberedPath(prefix, start + i) }) }));
	return { pages, stageId: prefix === undefined ? catalogId : undefined };
}

/** 单组、未截断的纯链接列表已有完整可见证据，可在同一次观察中建立索引。混杂页面仍需明确选择器。 */
export function snapshotCatalog(task: Task, snapshot: BrowserSnapshot) {
	const controls = snapshot.controls;
	if (controls.length < 2 || snapshot.moreControls || snapshot.moreText || snapshot.controlOffset || snapshot.textOffset
		|| controls.some(link => link.role !== 'link' || !link.target || !link.anchorText || link.anchorText.length > 300)
		|| !snapshot.selectorHints?.some(h => h.selector.endsWith('[href]') && h.seen === controls.length)) return;
	const origin = browserUrl(snapshot.source)?.origin;
	if (!origin) return;
	try {
		// 无障碍名称可能是“点击阅读”，不能当作原文标题写入成品。
		const rows = controls.map(link => ({ text: link.anchorText!, url: link.target! }));
		const { catalogId, count, first } = rememberCatalog(task, origin, snapshot.source,
			{ title: snapshot.title, count: rows.length, rows }, { text: 'textContent', url: 'href' });
		return { catalogId, count, firstUrl: first!.url };
	} catch {
		// 不为含敏感参数、重复链接等情况生成引用；不能影响正常页面观察。
		return;
	}
}

import type { Transport } from '../types';
import { effortPath, effortTables, indexPath, indexPaths, type EffortSite } from './effortDiscovery';
import { cerebrasEfforts, effortDocuments, effortModelId, effortNames, googleEfforts, groqEfforts, openaiEfforts, openaiPageIds,
	type EffortRecord } from './effortDocuments';
import { responseBytes } from './mediaApi';

type Source = keyof typeof effortDocuments;
type PageKey = Source | `openai/${string}` | `https://${string}`;
type Page = { key: PageKey; checked: number; rows: EffortRecord[]; index?: string[] };
type Pending = { promise: Promise<Page | undefined>; controller: AbortController; users: number };
type Wait = <T>(job: Promise<T>, signal?: AbortSignal) => Promise<T>;

interface Options {
	now?: () => number;
	files?: {
		readEfforts?(): Promise<unknown>;
		writeEfforts?(pages: unknown): Promise<void>;
	};
}

const day = 86400000;
const retryDelay = 15 * 60000;
const slug = /^[a-z0-9][a-z0-9.-]{0,127}$/u;
const sources = { google: googleEfforts, groq: groqEfforts, cerebras: cerebrasEfforts };
const isSlug = (value: unknown): value is string => typeof value === 'string' && slug.test(value);
const isSource = (key: string): key is Source => Object.prototype.hasOwnProperty.call(effortDocuments, key);

function validRow(row: unknown): row is EffortRecord {
	if (!row || typeof row !== 'object') return false;
	const { model, original, supported, required } = row as Partial<EffortRecord>;
	return typeof model === 'string' && effortModelId.test(model)
		&& Array.isArray(supported) && supported.length > 0 && supported.every(e => effortNames.includes(e))
		&& typeof original === 'string' && (supported.includes(original) || original === 'none' || original === 'default')
		&& (required === undefined || required === true) && Object.keys(row).every(k => ['model', 'original', 'supported', 'required'].includes(k));
}

// 协议仅作为本地缓存键的一部分。请求地址由当前内置连接重新推导，不使用缓存提供的主机名。
function sitePage(key: string) {
	if (!key.startsWith('https://')) return;
	const url = URL.parse(key);
	if (!url || url.username || url.password || url.port || url.search) return;
	const protocol = url.hash.slice(1);
	if (protocol !== 'openai-responses' && protocol !== 'openai-completions') return;
	if (url.pathname !== indexPath && !effortPath(url.pathname)) return;
	url.hash = '';
	return { url: url.href, origin: url.origin, path: url.pathname, protocol } as const;
}

function validPage(value: unknown): value is Page {
	if (!value || typeof value !== 'object' || !Object.keys(value).every(k => ['key', 'checked', 'rows', 'index'].includes(k))) return false;
	const { key, checked, rows, index } = value as Partial<Page>;
	if (typeof checked !== 'number' || !Number.isSafeInteger(checked) || typeof key !== 'string'
		|| !Array.isArray(rows) || !rows.every(validRow) || new Set(rows.map(r => r.model)).size !== rows.length) return false;
	if (key === 'openai') return !rows.length && Array.isArray(index) && index.length > 0 && index.every(isSlug);
	const page = sitePage(key);
	if (page) return page.path === indexPath ? !rows.length && Array.isArray(index) && index.length <= 3 && index.every(effortPath)
		: index === undefined;
	if (index) return false;
	if (isSource(key)) return rows.length > 0;
	return key.startsWith('openai/') && isSlug(key.slice(7)) && (!rows.length || rows.some(r => r.model === key.slice(7)));
}

async function download(key: PageKey, fetch: Transport['fetch'], signal: AbortSignal, now: () => number) {
	const page = sitePage(key);
	if (!page && !isSource(key) && !key.startsWith('openai/')) return;
	const url = page?.url ?? (isSource(key) ? effortDocuments[key] : 'https://developers.openai.com/api/docs/models/' + key.slice(7) + '.md');
	const response = await fetch(url, { signal, redirect: 'error', credentials: 'omit', headers: { accept: 'text/markdown' } });
	if (response.redirected || (response.url && response.url !== url)
		|| !/^text\/(?:markdown|plain)(?:;|$)/iu.test(response.headers.get('content-type') ?? '')) {
		await response.body?.cancel();
		return;
	}
	const text = (await responseBytes(response, 512 * 1024, signal)).toString('utf8').replaceAll('\r\n', '\n');
	signal.throwIfAborted();
	if (page) {
		if (page.path === indexPath) return { key, checked: now(), rows: [], index: indexPaths(text, page.origin) };
		if (!/^#+ /mu.test(text) && !/^\|.+\|$/mu.test(text)) return;
		return { key, checked: now(), rows: effortTables(text, page.protocol) };
	}
	if (key === 'openai') return { key, checked: now(), rows: [], index: openaiPageIds(text) };
	if (isSource(key)) return { key, checked: now(), rows: sources[key](text) };
	const id = key.slice(7);
	// 只有型号页本身匹配时才短期记住“没有明确默认档”。错误页和登录页均不保存。
	if (!text.includes('Model ID: `' + id + '`')) return;
	return { key, checked: now(), rows: openaiEfforts(text, id) };
}

/** 只保存已解析的公开资料。取消一个窗口的等待不应影响另一位仍在等待的调用方。 */
export function createEffortDocumentCache({ files, now = Date.now }: Options, wait: Wait) {
	const pages = new Map<PageKey, Page>();
	const pending = new Map<PageKey, Pending>();
	const retry = new Map<PageKey, number>();
	let loading: Promise<void> | undefined;
	let dirty = false;
	const fresh = (p: Page) => {
		const age = now() - p.checked;
		return age >= 0 && age < (p.rows.length ? 7 * day : day);
	};
	async function load() {
		const saved = await files?.readEfforts?.().catch(() => undefined);
		if (Array.isArray(saved)) for (const page of saved) {
			if (validPage(page) && fresh(page)) pages.set(page.key, page);
		}
	}
	async function read(key: PageKey, fetch: Transport['fetch'], signal: AbortSignal) {
		signal.throwIfAborted();
		const old = pages.get(key);
		if (old && fresh(old)) return old;
		if ((retry.get(key) ?? 0) > now()) return;
		let job = pending.get(key);
		if (!job) {
			const controller = new AbortController();
			const promise = download(key, fetch, controller.signal, now).catch(() => undefined).then(page => {
				if (controller.signal.aborted) return;
				if (!validPage(page)) {
					retry.set(key, now() + retryDelay);
					return;
				}
				dirty = true;
				pages.set(key, page);
				retry.delete(key);
				return page;
			}).finally(() => {
				if (pending.get(key)?.controller === controller) pending.delete(key);
			});
			job = { promise, controller, users: 0 };
			pending.set(key, job);
		}
		job.users++;
		try { return await wait(job.promise, signal); }
		finally {
			job.users--;
			if (!job.users && pending.get(key) === job) {
				if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError') retry.set(key, now() + retryDelay);
				pending.delete(key);
				job.controller.abort();
			}
		}
	}

	return {
		clear() {
			for (const job of pending.values()) job.controller.abort();
			pending.clear();
			pages.clear();
			retry.clear();
			dirty = false;
			loading = undefined;
		},
		async lookup(provider: string, models: Set<string>, fetch: Transport['fetch'], signal?: AbortSignal, site?: EffortSite) {
			const matches = new Map<string, EffortRecord & { checkedAt: string }>();
			if (!models.size) return matches;
			const timeout = AbortSignal.timeout(5000);
			const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
			const duplicates = new Set<string>();
			const collect = (page?: Page) => {
				if (!page) return;
				for (const row of page.rows) if (models.has(row.model)) {
					if (matches.has(row.model)) duplicates.add(row.model);
					matches.set(row.model, { ...row, checkedAt: new Date(page.checked).toISOString() });
				}
			};
			try {
				await wait(loading ??= load(), stop);
				if (site) {
					const readPath = (path: string) => read(`${site.origin}${path}#${site.protocol}` as PageKey, fetch, stop);
					const first = await readPath(indexPath);
					if (first?.index) {
						const results = await Promise.all(first.index.map(readPath));
						// 多页必须全部可核对，超时的另一页可能含有冲突声明。
						if (results.every(Boolean)) results.forEach(collect);
					}
				} else if (isSource(provider)) {
					const first = await read(provider, fetch, stop);
					collect(first);
					if (first?.index) {
						// 只从固定官方索引挑公开路径。日期仅用于定位页面，快照必须在型号页逐字出现。
						const wanted = new Set([...models].map(id => id.replace(/-\d{4}-\d{2}-\d{2}$/u, '')));
						const keys = first.index.filter(id => models.has(id) || wanted.has(id));
						for (let i = 0; i < keys.length; i += 4) {
							await Promise.all(keys.slice(i, i + 4).map(async id => collect(await read(`openai/${id}`, fetch, stop))));
						}
					}
				}
			} catch {
				// 部分页面超时也保留其他已确认的资料。用户主动取消时不发布目录。
				signal?.throwIfAborted();
			}
			if (dirty) {
				dirty = false;
				await files?.writeEfforts?.([...pages.values()].filter(fresh)).catch(() => { dirty = true; });
			}
			signal?.throwIfAborted();
			for (const id of duplicates) matches.delete(id);
			return matches;
		},
	};
}

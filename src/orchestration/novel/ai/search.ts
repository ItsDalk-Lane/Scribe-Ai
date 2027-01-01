import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ScribeServices } from '../../../types';
import { evaluateScopePath, isPathWithinDirectory, tokenizeSearchQuery, type KnowledgeSearchHit } from '../../knowledge';
import { SCRIBE_DATA_DIRECTORY } from '../../storage/paths';
import { memoryRoots } from '../../settings/legacyMemory';
import { includedNote, type SearchOptions } from '../../semantic/sourceIndex';
import type { Evidence } from '../../semantic/sources';
import { pathKind } from '../format/schema';
import type { NovelBook, NovelNote } from '../model';
import { isRecordPath } from '../records';
import { novelVisibility } from './context';
import { labels } from './instructions';
import { planTargets } from './targets';
import type { NovelRef, NovelRequest } from './types';

export interface NovelSearch {
	kind: 'semantic' | 'keyword' | 'unavailable';
	message: string;
	refs: NovelRef[];
	/** Call with the reloaded book and the final request, including the chosen subset of refs. */
	verify: (currentBook?: NovelBook, currentRequest?: NovelRequest) => Promise<boolean>;
}

const unavailable = (message: string): NovelSearch => ({ kind: 'unavailable', message, refs: [], verify: async () => false });
const limit = 8;
type Entry = { note: NovelNote; keys: string[]; whole: boolean };
type SemanticRef = { documentPath: string; chunkIndex: number; contentHash: string; documentVersion: string };
type Match = { ref: NovelRef; evidence?: Evidence; semantic?: SemanticRef };
const key = (r: NovelRef) => JSON.stringify([r.bookId, r.noteId, r.version, r.field, r.text]);

type BookIndexScope = 'indexOff' | 'indexExcluded' | 'indexPaused' | 'indexLocal' | 'indexExternal';

function knowledgeIncludesNote(path: string, services: ScribeServices): boolean {
	const status = services.knowledge.snapshot().status;
	if (!status) return false;
	const scope = status.scope;
	if (scope.scope.kind === 'directory' && !isPathWithinDirectory(path, scope.scope.path)) return false;
	const evaluation = evaluateScopePath(path, {
		categories: scope.categories,
		excludeDirectories: scope.excludeDirectories,
		excludeFiles: scope.excludeFiles,
		configDir: services.app.vault.configDir,
		pluginDataDir: SCRIBE_DATA_DIRECTORY,
		memoryRoots: memoryRoots(services.settings?.memory),
	});
	return evaluation.allowed && evaluation.kind === 'markdown';
}

function knowledgeScopeState(root: string, services: ScribeServices): BookIndexScope {
	const snapshot = services.knowledge.snapshot();
	if (snapshot.availability !== 'ready' || !snapshot.status) return 'indexOff';
	const status = snapshot.status;
	if (!status.enabled) return 'indexOff';
	const scope = status.scope;
	if (scope.scope.kind === 'directory' && !isPathWithinDirectory(root, scope.scope.path)) return 'indexExcluded';
	const evaluation = evaluateScopePath(root + '/preview.md', {
		categories: scope.categories,
		excludeDirectories: scope.excludeDirectories,
		excludeFiles: scope.excludeFiles,
		configDir: services.app.vault.configDir,
		pluginDataDir: SCRIBE_DATA_DIRECTORY,
		memoryRoots: memoryRoots(services.settings?.memory),
	});
	if (!evaluation.allowed || evaluation.kind !== 'markdown') return 'indexExcluded';
	if (status.authorization !== 'valid') return 'indexPaused';
	const embedding = services.knowledge.describeReceivers().find((item) => item.role === 'embedding');
	if (!embedding?.available || embedding.restricted) return 'indexPaused';
	return embedding.local ? 'indexLocal' : 'indexExternal';
}

/** Read the vault's current policy without starting a lookup, downloading a model or changing consent. */
export function bookIndexScope(root: string, services: Pick<ScribeServices, 'localSearch' | 'app'> & Partial<Pick<ScribeServices, 'knowledge' | 'settings'>>): BookIndexScope {
	if (services.knowledge) return knowledgeScopeState(root, services as ScribeServices);
	const index = services.localSearch;
	if (!index?.config.enabled) return 'indexOff';
	if (!includedNote(root + '/preview.md', index.config.exclude, services.app.vault.configDir, memoryRoots(services.settings?.memory))) return 'indexExcluded';
	const target = index.target;
	if (!target || target.restricted || !index.authorized) return 'indexPaused';
	return target.local ? 'indexLocal' : 'indexExternal';
}

/** Do not grant the index access to a note whose other sections may reveal later events. */
function scope(book: NovelBook, r: NovelRequest, services: ScribeServices,
	include: (path: string) => boolean = (path) => includedNote(path, services.localSearch.config.exclude, services.app.vault.configDir, memoryRoots(services.settings?.memory))) {
	const target = planTargets(book, { ...r, hint: r.hint?.trim() || '查找资料', fillOnly: false });
	const { visible, whole } = novelVisibility(book, r, target);
	const paths = new Map<string, Entry>();
	for (const note of book.notes) {
		const { kind, path, fields } = note;
		if (!note.version || note.readOnly || kind === 'meta' || kind === 'guide' || target.notes.includes(note)
			|| r.exclude?.includes(note.id) || !include(path)
			|| !(kind === 'memory' ? isRecordPath(book.root, path) : pathKind(book.root, path) === kind)) continue;
		const known = Object.keys(fields);
		const keys = known.filter(field => visible(note, field, false, false));
		if (!keys.some(field => fields[field]?.trim())) continue;
		if (paths.has(path)) throw new Error('本书存在重复的资料路径，请先核对。');
		paths.set(path, { note, keys, whole: whole(note) && keys.length === known.length });
	}
	return paths;
}

function match(book: NovelBook, note: NovelNote, field: string, text: string, evidence?: Evidence): Match {
	const line = evidence?.line ? '第 ' + evidence.line + ' 行' : undefined;
	return { ref: {
		bookId: book.id, noteId: note.id, version: note.version, field, text,
		label: [note.fields.name, labels[field] ?? field, line].filter(Boolean).join(' · '),
	}, evidence };
}

// Direct, case-sensitive matching against already opened fields. No secondary index or embedding call.
function exactMatches(book: NovelBook, paths: Map<string, Entry>, query: string, matches: Match[]) {
	for (const { note, keys } of paths.values()) {
		for (const field of keys) {
			if (matches.length >= limit) return;
			const raw = note.fields[field]!;
			const at = raw.indexOf(query);
			if (at < 0 || matches.some(m => m.ref.noteId === note.id && m.ref.field === field && m.ref.text?.includes(query))) continue;
			let from = Math.max(0, at - 100), to = Math.min(raw.length, at + query.length + 160);
			if (/[\udc00-\udfff]/u.test(raw.charAt(from))) from--;
			if (/[\udc00-\udfff]/u.test(raw.charAt(to))) to++;
			matches.push(match(book, note, field, raw.slice(from, to)));
		}
	}
}

function binding(services: ScribeServices) {
	const { config, target, version, authorized } = services.localSearch;
	return JSON.stringify([version, config.enabled, config.exclude, config.model, config.consent,
		authorized, target?.local, target?.restricted, target?.identity, target?.space, services.app.vault.configDir]);
}

function contextKey(book: NovelBook, r: NovelRequest) {
	return JSON.stringify([book.id, book.root, r.step, r.mode === 'assist' && r.tool === 'review' ? 'review' : r.mode,
		r.noteId, r.ids, r.all, r.newCount, r.pov]);
}

/** 只有真正由本机向量召回贡献的命中才算语义引用，纯关键词命中不能冒充语义结果。 */
function hitIsSemantic(hit: KnowledgeSearchHit): boolean {
	return hit.matchSources.some((source) => source === 'chunk-vector' || source === 'knowledge' || source === 'title')
		|| hit.scores.vector !== undefined || hit.scores.knowledgeVector !== undefined || hit.scores.titleVector !== undefined;
}

function queryMatchRank(text: string, query: string): number {
	const normalizedText = text.normalize('NFKC').toLowerCase();
	const normalizedQuery = query.normalize('NFKC').toLowerCase();
	if (!normalizedQuery) return 0;
	if (normalizedText.includes(normalizedQuery) || normalizedQuery.includes(normalizedText)) return 2;
	const queryTokens = tokenizeSearchQuery(normalizedQuery);
	if (!queryTokens.length) return 0;
	const textTokens = new Set(tokenizeSearchQuery(normalizedText));
	return queryTokens.some((token) => textTokens.has(token)) ? 1 : 0;
}

interface HitExcerpt { field: string; text: string }

/**
 * 从完全可见笔记的单个允许字段核对出真实原文片段。
 * 分块可能拼接标题、跨字段并把空行规整成单个换行，整块往往不在任何单字段中；
 * 此时逐行回退，优先选择与查询相关且更有内容的真实原文行。
 */
function excerptFromHit(note: NovelNote, keys: readonly string[], hitText: string, query: string): HitExcerpt | undefined {
	const full = hitText.trim();
	if (!full) return undefined;
	const direct = keys.filter((field) => note.fields[field]?.includes(full));
	if (direct.length === 1) return { field: direct[0]!, text: full };
	const segments = new Set<string>();
	for (const raw of hitText.split('\n')) {
		const line = raw.trim();
		if (line && /[\p{L}\p{N}]/u.test(line)) segments.add(line);
	}
	let best: { field: string; text: string; rank: number; length: number } | undefined;
	for (const segment of segments) {
		const rank = queryMatchRank(segment, query);
		for (const field of keys) {
			if (!note.fields[field]?.includes(segment)) continue;
			const candidate = { field, text: segment, rank, length: segment.length };
			if (!best || candidate.rank > best.rank
				|| (candidate.rank === best.rank && candidate.length > best.length)
				|| (candidate.rank === best.rank && candidate.length === best.length && candidate.field < best.field)) {
				best = candidate;
			}
		}
	}
	return best ? { field: best.field, text: best.text } : undefined;
}

/** 按原文定位摘录起始行；命中不唯一或原文不可用时省略行号，避免把分块起始行误当摘录行。 */
function locateExcerptLine(source: string, excerpt: string, lineStart?: number, lineEnd?: number): number | undefined {
	const lines = source.replace(/\r\n?/gu, '\n').split('\n');
	const needle = excerpt.replace(/\r\n?/gu, '\n');
	if (!needle) return undefined;
	let from = 1;
	let to = lines.length;
	if (lineStart !== undefined && Number.isInteger(lineStart) && lineStart >= 1) {
		if (lineStart > lines.length) return undefined;
		from = lineStart;
		to = lineEnd !== undefined && Number.isInteger(lineEnd) && lineEnd >= from ? Math.min(lineEnd, lines.length) : lines.length;
	}
	const region = lines.slice(from - 1, to).join('\n');
	const at = region.indexOf(needle);
	if (at < 0 || region.indexOf(needle, at + 1) >= 0) return undefined;
	let line = from;
	for (let i = 0; i < at; i++) if (region.charCodeAt(i) === 10) line++;
	return line;
}

/** 本地知识库分支：只使用本机嵌入的快速检索，其他情况退回逐字原文匹配，绝不外发。 */
async function searchNovelKnowledge(book: NovelBook, request: NovelRequest, q: string, services: ScribeServices,
	signal: AbortSignal): Promise<NovelSearch> {
	const host = services.knowledge;
	const state = knowledgeScopeState(book.root, services);
	if (state === 'indexOff') return unavailable('本地知识库未开启，仍可手动引用本书资料。');
	const include = (path: string) => knowledgeIncludesNote(path, services);
	const paths = scope(book, request, services, include);
	if (!paths.size) return unavailable('当前步骤和视点下没有可额外检索的资料。');
	const initial = host.retrievalSignature();
	const context = contextKey(book, request);
	const valid = () => !signal.aborted && host.retrievalSignature() === initial;
	// 知识库检索与回执只认库内相对路径，传入绝对路径会被全部过滤成空候选。
	const allowed = new Set<string>();
	for (const [path, entry] of paths) if (entry.whole) allowed.add(path);
	const allowedPaths = [...allowed].sort();
	const matches: Match[] = [];
	let message = '';
	let receipt: unknown;
	const vaultRoot = typeof host.vaultRoot === 'string' && host.vaultRoot ? host.vaultRoot : undefined;
	const sourceCache = new Map<string, Promise<string | undefined>>();
	const readSource = (path: string): Promise<string | undefined> => {
		if (!vaultRoot) return Promise.resolve(undefined);
		let cached = sourceCache.get(path);
		if (!cached) {
			cached = readFile(join(vaultRoot, path), 'utf8').catch(() => undefined);
			sourceCache.set(path, cached);
		}
		return cached;
	};
	if (!allowed.size) message = '可用资料只有部分字段可见。';
	else if (state !== 'indexLocal') message = '未启用已授权的本机嵌入模型。';
	else {
		try {
			const result = await host.search({
				query: q, mode: 'fast', limit, signal,
				access: { allowedPaths },
			});
			signal.throwIfAborted();
			if (!valid()) return unavailable('检索权限或模型已变化，请重新查找。');
			if (result.status === 'ok') {
				receipt = result.receipt;
				for (const hit of result.hits) {
					if (matches.length >= limit) break;
					const entry = paths.get(hit.documentPath);
					if (!entry?.whole || !hit.text.trim()) continue;
					const excerpt = excerptFromHit(entry.note, entry.keys, hit.text, q);
					if (!excerpt) continue;
					const source = await readSource(entry.note.path);
					const line = source === undefined ? undefined : locateExcerptLine(source, excerpt.text, hit.locator.lineStart, hit.locator.lineEnd);
					const evidence = evidenceFromHit(hit, line);
					const item = match(book, entry.note, excerpt.field, excerpt.text, evidence);
					if (hitIsSemantic(hit)) {
						item.semantic = { documentPath: hit.documentPath, chunkIndex: hit.chunkIndex, contentHash: hit.contentHash, documentVersion: hit.documentVersion };
					}
					if (!matches.some((existing) => key(existing.ref) === key(item.ref))) matches.push(item);
				}
			} else if (result.status !== 'no-hit') {
				message = '本机向量检索未就绪。';
			}
		} catch (error) {
			if (error instanceof Error && error.name === 'AbortError') throw error;
			signal.throwIfAborted();
			if (!valid()) return unavailable('检索权限或模型已变化，请重新查找。');
			message = '本机索引暂不可用。';
		}
	}
	exactMatches(book, paths, q, matches);
	const semantic = matches.some((item) => Boolean(item.semantic));
	message += semantic ? '已使用本机混合检索，受限字段仅做原文匹配。'
		: '仅在本书可见范围内匹配关键词和原文。';
	const refs = matches.map((item) => ({ ...item.ref }));
	const verify: NovelSearch['verify'] = async (latest = book, r = request) => {
		try {
			if (!valid() || context !== contextKey(latest, r)) return false;
			const allowedScope = scope(latest, r, services, include);
			const selected = r.retrieved ?? refs;
			const semanticRefs: SemanticRef[] = [];
			for (const ref of selected) {
				const item = matches.find((candidate) => key(candidate.ref) === key(ref));
				const original = book.notes.find((note) => note.id === ref.noteId);
				const current = original && allowedScope.get(original.path);
				if (!item || !ref.text || !current || current.note.id !== ref.noteId || current.note.version !== ref.version
					|| !current.keys.includes(ref.field) || !current.note.fields[ref.field]?.includes(ref.text)) return false;
				if (item.evidence && !current.whole) return false;
				if (item.semantic) {
					if (!current.whole) return false;
					semanticRefs.push(item.semantic);
				}
			}
			if (semanticRefs.length && receipt !== undefined && receipt !== null) {
				const checked = host.readReceipt(receipt, { access: { allowedPaths } });
				if (checked.status !== 'ok') return false;
				for (const semanticRef of semanticRefs) {
					const row = checked.items.find((item) => item.documentPath === semanticRef.documentPath
						&& item.chunkIndex === semanticRef.chunkIndex && item.contentHash === semanticRef.contentHash
						&& item.documentVersion === semanticRef.documentVersion);
					if (!row || row.state !== 'verified') return false;
				}
			}
			return valid();
		} catch {
			return false;
		}
	};
	if (!await verify(book, { ...request, retrieved: refs })) {
		signal.throwIfAborted();
		return unavailable('引用资料或授权已变化，请重新查找。');
	}
	return { kind: semantic ? 'semantic' : 'keyword', message, refs, verify };
}

function evidenceFromHit(hit: KnowledgeSearchHit, line?: number): Evidence {
	return {
		source: 'notes', id: hit.documentPath, key: String(hit.chunkId ?? hit.chunkIndex),
		title: hit.documentTitle, text: hit.text, ...(line !== undefined ? { line } : {}), hash: hit.contentHash, score: hit.score,
	};
}

/** User-initiated search does not itself authorize forwarding the results to a writing model. */
export async function searchNovel(book: NovelBook, request: NovelRequest, query: string, services: ScribeServices,
	signal: AbortSignal): Promise<NovelSearch> {
	signal.throwIfAborted();
	const index = services.localSearch;
	const q = query.trim();
	if (!q) return unavailable('请输入要在本书中查找的内容。');
	if (request.mode === 'memory') return unavailable('提取故事记录时只使用本章原文。');
	if (services.knowledge) return searchNovelKnowledge(book, request, q, services, signal);
	if (!index?.config.enabled) return unavailable('本地笔记检索未开启，仍可手动引用本书资料。');
	const initial = binding(services), context = contextKey(book, request);
	const valid = () => !signal.aborted && services.localSearch === index && initial === binding(services);
	const paths = scope(book, request, services);
	if (!paths.size) return unavailable('当前步骤和视点下没有可额外检索的资料。');
	const absolute = new Set<string>();
	for (const [path, entry] of paths) if (entry.whole) absolute.add(join(dirname(services.paths.data), path));
	const options: SearchOptions = {
		folder: book.root, limit, cutoff: Date.now(), signal, allowed: valid,
		permissions: {
			canRetrieveNote: path => absolute.has(path),
			canRead: () => false, canWrite: () => false, canCallTool: () => false, canSendOutbound: () => false,
		},
	};
	const matches: Match[] = [];
	const target = index.target;
	let semantic = false, message = '';
	if (!absolute.size) message = '可用资料只有部分字段可见。';
	else if (!target?.local || target.restricted || !index.authorized) message = '未启用已授权的本机嵌入模型。';
	else {
		try {
			const report = await index.search(q, options);
			signal.throwIfAborted();
			if (!valid()) return unavailable('检索权限或模型已变化，请重新查找。');
			semantic = report.hybrid;
			if (report.issue || !semantic) message = '本机向量检索未就绪。';
			for (const hit of report.items) {
				const entry = paths.get(hit.id);
				if (matches.length >= limit || hit.source !== 'notes' || !entry?.whole || !hit.text.trim()) continue;
				const keys = entry.keys.filter(field => entry.note.fields[field]?.includes(hit.text));
				if (keys.length !== 1) continue;
				const item = match(book, entry.note, keys[0]!, hit.text, hit);
				if (!matches.some(m => key(m.ref) === key(item.ref))) matches.push(item);
			}
		} catch {
			signal.throwIfAborted();
			if (!valid()) return unavailable('检索权限或模型已变化，请重新查找。');
			message = '本机索引暂不可用。';
		}
	}
	exactMatches(book, paths, q, matches);
	message += semantic ? '已使用本机混合检索，受限字段仅做原文匹配。'
		: '仅在本书可见范围内匹配关键词和原文。';
	const refs = matches.map(m => ({ ...m.ref }));
	const verify: NovelSearch['verify'] = async (latest = book, r = request) => {
		try {
			if (!valid() || context !== contextKey(latest, r)) return false;
			const allowed = scope(latest, r, services);
			const selected = r.retrieved ?? refs;
			const evidence: Evidence[] = [];
			for (const ref of selected) {
				const item = matches.find(m => key(m.ref) === key(ref));
				const original = book.notes.find(n => n.id === ref.noteId);
				const current = original && allowed.get(original.path);
				if (!item || !ref.text || !current || current.note.id !== ref.noteId || current.note.version !== ref.version
					|| !current.keys.includes(ref.field) || !current.note.fields[ref.field]?.includes(ref.text)) return false;
				if (item.evidence) {
					if (!current.whole) return false;
					evidence.push(item.evidence);
				}
			}
			return (!evidence.length || await index.verify(evidence, options)) && valid();
		} catch { return false; }
	};
	if (!await verify(book, { ...request, retrieved: refs })) {
		signal.throwIfAborted();
		return unavailable('引用资料或授权已变化，请重新查找。');
	}
	return { kind: semantic ? 'semantic' : 'keyword', message, refs, verify };
}

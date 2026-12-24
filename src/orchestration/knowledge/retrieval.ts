import type { KnowledgeConfig } from './config';
import { isPathWithinDirectory, normalizeVaultRelativePath, fileNameWithoutExtension } from './formats';
import { tokenizeSearchQuery, tokenizeSearchText } from './search';
import type { KnowledgeDatabase } from './database';
import {
	knowledgeError,
	type ChunkLocator,
	type ChunkRecord,
	type EntityRecord,
	type KnowledgeDiagnostic,
	type KnowledgeDocumentKind,
	type KnowledgeDocumentRecord,
	type KnowledgePointRecord,
	type ObsidianMetadata,
	type RelationRecord,
} from './types';
import { KnowledgeError } from './types';

export const DEFAULT_KNOWLEDGE_SEARCH_LIMIT = 5;
export const MAX_KNOWLEDGE_SEARCH_LIMIT = 20;
const RECALL_LIMIT = 16;
const EXPAND_DOCS_LIMIT = 8;
const KEYWORD_CANDIDATE_LIMIT = 80;
const RERANK_CANDIDATES = 12;

export type KnowledgeSearchMode = 'fast' | 'deep';
export type KnowledgeSearchStatus = 'ok' | 'no-hit' | 'not-ready' | 'failed';
export type KnowledgeDegradedReason =
	| 'keyword-only'
	| 'embedding-unavailable'
	| 'query-embedding-failed'
	| 'vector-dimension-mismatch'
	| 'deep-unauthorized'
	| 'deep-entities-failed'
	| 'deep-rerank-failed'
	| 'budget-exhausted'
	| 'scope-changed'
	| 'index-incomplete';

export interface KnowledgeRetrievalAccess {
	/** 调用方按当前权限/工作区给出的文档白名单；与知识库自身范围取交集。 */
	allowedPaths?: readonly string[];
	workspacePrefix?: string;
	canRead?: (documentPath: string) => boolean;
}

export interface KnowledgeSearchOptions {
	query: string;
	limit?: number;
	mode?: KnowledgeSearchMode;
	access?: KnowledgeRetrievalAccess;
	signal?: AbortSignal;
	/** 调用方在排队等待与各阶段前后复核权限/偏好仍有效；返回 false 时丢弃结果。 */
	canContinue?: () => boolean;
}

export interface KnowledgeSearchStage {
	name: string;
	durationMs: number;
	candidates?: number;
	detail?: string;
}

export interface KnowledgeHitScores {
	vector?: number;
	knowledgeVector?: number;
	titleVector?: number;
	entityVector?: number;
	relationVector?: number;
	lexical?: number;
	graph?: number;
	rerank?: number;
}

export interface KnowledgeSearchHit {
	documentPath: string;
	documentTitle: string;
	documentKind: KnowledgeDocumentKind;
	chunkId?: number;
	chunkIndex: number;
	contentHash: string;
	documentVersion: string;
	documentContentFingerprint: string;
	locator: ChunkLocator;
	headingPath: string[];
	/** 分块覆盖的原始文档块序号；DOCX 没有标题时用于段落定位。 */
	blockIndexes?: number[];
	text: string;
	score: number;
	scores: KnowledgeHitScores;
	knowledgePoints: Array<{ key: string; title: string; summary: string | null; category: string | null; keywords: string[] }>;
	entities: Array<{ key: string; name: string; type: string }>;
	matchSources: Array<'knowledge' | 'title' | 'entity' | 'chunk-vector' | 'keyword' | 'graph' | 'rerank'>;
}

export interface KnowledgeSearchResult {
	status: KnowledgeSearchStatus;
	mode: KnowledgeSearchMode;
	hits: KnowledgeSearchHit[];
	receipt: KnowledgeSearchReceipt | null;
	durationMs: number;
	stages: KnowledgeSearchStage[];
	degraded: KnowledgeDegradedReason[];
	generation: number;
	indexing: { pending: number; building: boolean };
	diagnostic?: KnowledgeDiagnostic;
}

export interface KnowledgeSearchReceiptItem {
	documentPath: string;
	documentVersion: string;
	chunkIndex: number;
	contentHash: string;
	knowledgePointKeys: string[];
}

/** 工具卡片历史保存的回执：只记录来源标识与版本，不含原文、摘要或实体描述。 */
export interface KnowledgeSearchReceipt {
	version: 1;
	at: number;
	mode: KnowledgeSearchMode;
	query: string;
	generation: number;
	items: KnowledgeSearchReceiptItem[];
}

export interface KnowledgeReceiptReadItem {
	documentPath: string;
	chunkIndex: number;
	contentHash: string;
	documentVersion: string;
	state: 'verified' | 'changed' | 'removed' | 'unauthorized';
	hit?: KnowledgeSearchHit;
}

export interface KnowledgeReceiptReadResult {
	status: 'ok' | 'no-hit' | 'not-ready' | 'failed';
	items: KnowledgeReceiptReadItem[];
	durationMs: number;
	diagnostic?: KnowledgeDiagnostic;
}

/** 检索需要的模型侧能力由服务注入；任何失败都应转为降级而不是泄露原文。 */
export interface KnowledgeRetrievalHooks {
	embedQuery(query: string, signal: AbortSignal): Promise<Float32Array>;
	extractQueryEntities(query: string, signal: AbortSignal): Promise<string[]>;
	rerank(
		query: string,
		candidates: readonly { title: string; summary: string; documentPath?: string; documentVersion?: string }[],
		signal: AbortSignal,
		validate?: () => boolean,
	): Promise<number[]>;
}

export interface KnowledgeRetrievalDeps {
	db: KnowledgeDatabase;
	getConfig(): KnowledgeConfig;
	getGeneration(): number;
	getVectorModel(): string | null;
	getExtractorId(): string | null;
	isPathAllowed(documentPath: string): boolean;
	/** 真实文件仍与索引记录一致（非缺失、非链接、大小与 mtime 未变）；缺省视为一致（兼容纯离线单测）。 */
	isDocumentFresh?(doc: KnowledgeDocumentRecord): boolean;
	/** 当前授权/接收方/设备是否仍有效；缺省视为有效（仅兼容纯离线单测）。 */
	isAuthorized?(): boolean;
	/** 稳定的授权身份指纹，用于确认查询期间授权未被撤销后重新签发。 */
	getAuthorizationToken?(): string;
	hooks: KnowledgeRetrievalHooks;
	getPendingCount(): number;
	getBuilding(): boolean;
	now(): number;
}

interface AllowedContext {
	docs: Map<string, KnowledgeDocumentRecord>;
	paths: string[];
	points: KnowledgePointRecord[];
	pointsByKey: Map<string, KnowledgePointRecord>;
	entities: EntityRecord[];
	entitiesByKey: Map<string, EntityRecord>;
	relations: RelationRecord[];
	metadata: Map<string, ObsidianMetadata>;
}

function checkQueryAndLimit(query: unknown, limit: unknown): { query: string; limit: number } {
	if (typeof query !== 'string' || !query.trim()) throw knowledgeError('invalid-argument', '检索问题不能为空。');
	if (query.length > 4000) throw knowledgeError('invalid-argument', '检索问题过长。');
	const take = limit === undefined ? DEFAULT_KNOWLEDGE_SEARCH_LIMIT : limit;
	if (typeof take !== 'number' || !Number.isInteger(take) || take < 1 || take > MAX_KNOWLEDGE_SEARCH_LIMIT) {
		throw knowledgeError('invalid-argument', `检索数量必须在 1 到 ${MAX_KNOWLEDGE_SEARCH_LIMIT} 之间。`);
	}
	return { query: query.trim(), limit: take };
}

function accessAllows(path: string, access?: KnowledgeRetrievalAccess): boolean {
	if (!access) return true;
	if (access.allowedPaths !== undefined) {
		let allowed = false;
		for (const raw of access.allowedPaths) {
			const normalized = normalizeVaultRelativePath(raw);
			if (normalized === path) { allowed = true; break; }
		}
		if (!allowed) return false;
	}
	if (access.workspacePrefix !== undefined) {
		const prefix = normalizeVaultRelativePath(access.workspacePrefix);
		if (prefix === undefined || !isPathWithinDirectory(path, prefix)) return false;
	}
	if (access.canRead && !access.canRead(path)) return false;
	return true;
}

function loadAllowed(deps: KnowledgeRetrievalDeps, access?: KnowledgeRetrievalAccess): AllowedContext {
	const extractor = deps.getExtractorId();
	const allDocs = deps.db.listDocuments();
	const docs = new Map<string, KnowledgeDocumentRecord>();
	for (const doc of allDocs) {
		if (doc.status === 'failed') continue;
		if (!deps.isPathAllowed(doc.path)) continue;
		if (!accessAllows(doc.path, access)) continue;
		docs.set(doc.path, doc);
	}
	const paths = [...docs.keys()].sort();
	const points = extractor === null ? [] : deps.db.listKnowledgePoints({ docPaths: paths })
		.filter((point) => point.metadata?.extractor === extractor);
	const entities = extractor === null ? [] : deps.db.listEntities({ docPaths: paths })
		.filter((entity) => entity.metadata?.extractor === extractor);
	const relations = extractor === null ? [] : deps.db.listRelations({ docPaths: paths })
		.filter((relation) => relation.metadata?.extractor === extractor);
	return {
		docs,
		paths,
		points,
		pointsByKey: new Map(points.map((point) => [point.documentPath + '\0' + point.key, point])),
		entities,
		entitiesByKey: new Map(entities.map((entity) => [entity.documentPath + '\0' + entity.key, entity])),
		relations,
		metadata: new Map(deps.db.listObsidianMetadata({ docPaths: paths }).map((entry) => [entry.documentPath, entry.metadata])),
	};
}

function cosine(a: Float32Array, b: Float32Array): number | undefined {
	if (!a.length || a.length !== b.length) return undefined;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i++) {
		const x = a[i]!;
		const y = b[i]!;
		dot += x * y;
		normA += x * x;
		normB += y * y;
	}
	if (!(normA > 0) || !(normB > 0)) return undefined;
	return dot / Math.sqrt(normA * normB);
}

function recallFloor(values: readonly number[]): number {
	if (!values.length) return 0.35;
	if (values.length < 8) return 0.55;
	const average = values.reduce((sum, value) => sum + value, 0) / values.length;
	const variance = values.reduce((sum, value) => sum + (value - average) ** 2, 0) / values.length;
	return Math.min(0.95, Math.max(0.25, average + 2.5 * Math.sqrt(variance)));
}

function tokenizeForOverlap(text: string): Set<string> {
	return new Set(tokenizeSearchText(text));
}

function lexicalOverlap(queryTokens: readonly string[], text: string): number {
	if (!queryTokens.length || !text) return 0;
	const tokens = tokenizeForOverlap(text);
	let matched = 0;
	for (const token of queryTokens) if (tokens.has(token)) matched++;
	return matched / queryTokens.length;
}

function emptyHit(doc: KnowledgeDocumentRecord, chunk: ChunkRecord): KnowledgeSearchHit {
	return {
		documentPath: doc.path,
		documentTitle: doc.title,
		documentKind: doc.kind,
		chunkId: chunk.id,
		chunkIndex: chunk.index,
		contentHash: chunk.contentHash,
		documentVersion: doc.versionFingerprint,
		documentContentFingerprint: doc.contentFingerprint,
		locator: chunk.locator,
		headingPath: chunk.headingPath,
		...(chunk.blockIndexes.length ? { blockIndexes: [...chunk.blockIndexes] } : {}),
		text: chunk.text,
		score: 0,
		scores: {},
		knowledgePoints: [],
		entities: [],
		matchSources: [],
	};
}

function keywordFallback(
	deps: KnowledgeRetrievalDeps,
	query: string,
	limit: number,
	access: KnowledgeRetrievalAccess | undefined,
	startedAt: number,
	stages: KnowledgeSearchStage[],
	degraded: KnowledgeDegradedReason[],
	extraEntities: readonly string[],
): KnowledgeSearchResult {
	const allowed = loadAllowed(deps, access);
	const allowedSet = new Set(allowed.paths);
	const queries = [query, ...extraEntities];
	const merged = new Map<number, { hit: ReturnType<KnowledgeDatabase['searchChunks']>[number]; rank: number }>();
	for (const text of queries) {
		for (const hit of deps.db.searchChunks(text, { docPaths: allowed.paths, limit: KEYWORD_CANDIDATE_LIMIT })) {
			if (!allowedSet.has(hit.documentPath)) continue;
			const existing = merged.get(hit.chunkId);
			const previousRank = existing?.rank ?? Number.POSITIVE_INFINITY;
			const rank = hit.score;
			if (!existing || rank > previousRank) merged.set(hit.chunkId, { hit, rank });
		}
	}
	const ranked = [...merged.values()].sort((a, b) => b.rank - a.rank || a.hit.chunkId - b.hit.chunkId);
	const hits: KnowledgeSearchHit[] = [];
	for (const [position, entry] of ranked.entries()) {
		const doc = allowed.docs.get(entry.hit.documentPath);
		if (!doc) continue;
		const chunk: ChunkRecord = {
			id: entry.hit.chunkId, documentPath: entry.hit.documentPath, index: entry.hit.chunkIndex,
			text: entry.hit.text, contentHash: entry.hit.contentHash, locator: entry.hit.locator,
			headingPath: entry.hit.headingPath, blockIndexes: [],
		};
		const hit = emptyHit(doc, chunk);
		hit.score = 1 / (1 + position * 0.25);
		hit.scores.lexical = hit.score;
		hit.matchSources = ['keyword'];
		const point = allowed.points.find((item) => item.documentPath === doc.path
			&& (item.chunkIndexes.includes(chunk.index) || (item.chunkIndexes.length === 0 && chunk.index === 0)));
		if (point) hit.knowledgePoints = [{ key: point.key, title: point.title, summary: point.summary, category: point.category, keywords: point.keywords }];
		hits.push(hit);
		if (hits.length >= limit) break;
	}
	if (!degraded.includes('keyword-only')) degraded.push('keyword-only');
	stages.push({
		name: 'keyword-fallback',
		durationMs: Math.max(0, deps.now() - startedAt),
		candidates: hits.length,
	});
	return {
		status: hits.length ? 'ok' : 'no-hit',
		mode: 'fast',
		hits,
		receipt: null,
		durationMs: Math.max(0, deps.now() - startedAt),
		stages,
		degraded,
		generation: deps.getGeneration(),
		indexing: { pending: deps.getPendingCount(), building: deps.getBuilding() },
	};
}

function resolveWikilinkTargets(
	metadata: Map<string, ObsidianMetadata>,
	docs: Map<string, KnowledgeDocumentRecord>,
): Map<string, Map<string, number>> {
	// 归一化目标名（路径、去扩展名文件名、标题、别名）→ 文档路径。
	const lookup = new Map<string, Set<string>>();
	const add = (key: string, path: string) => {
		const normalized = key.normalize('NFKC').trim().toLowerCase().replace(/\\/gu, '/');
		if (!normalized) return;
		let set = lookup.get(normalized);
		if (!set) { set = new Set(); lookup.set(normalized, set); }
		set.add(path);
	};
	for (const [path, doc] of docs) {
		add(path, path);
		add(path.replace(/\.[a-z0-9]+$/iu, ''), path);
		const base = fileNameWithoutExtension(path).toLowerCase();
		add(base, path);
		add(doc.title, path);
		const meta = metadata.get(path);
		for (const alias of meta?.aliases ?? []) add(alias, path);
	}
	const edges = new Map<string, Map<string, number>>();
	const link = (from: string, to: string, weight: number) => {
		if (from === to) return;
		let row = edges.get(from);
		if (!row) { row = new Map(); edges.set(from, row); }
		row.set(to, (row.get(to) ?? 0) + weight);
	};
	for (const [path, meta] of metadata) {
		if (!docs.has(path)) continue;
		for (const wiki of meta.wikilinks) {
			const target = wiki.target.normalize('NFKC').trim().toLowerCase().replace(/\\/gu, '/');
			if (!target) continue;
			const direct = lookup.get(target) ?? lookup.get(target.replace(/\.[a-z0-9]+$/iu, '')) ?? lookup.get(fileNameWithoutExtension(target).toLowerCase());
			for (const other of direct ?? []) {
				if (other === path) continue;
				link(path, other, 1.5);
				link(other, path, 1.5);
			}
		}
	}
	return edges;
}

function addAssociationEdges(
	allowed: AllowedContext,
	edges: Map<string, Map<string, number>>,
): void {
	const link = (a: string, b: string, weight: number) => {
		if (a === b) return;
		for (const [from, to] of [[a, b], [b, a]] as const) {
			let row = edges.get(from);
			if (!row) { row = new Map(); edges.set(from, row); }
			row.set(to, (row.get(to) ?? 0) + weight);
		}
	};
	const group = (key: string, weight: number) => {
		const buckets = new Map<string, Set<string>>();
		for (const [path, meta] of allowed.metadata) {
			for (const value of meta.tags) {
				const normalized = value.normalize('NFKC').trim().toLowerCase();
				if (!normalized) continue;
				const bucketKey = key + ':' + normalized;
				let set = buckets.get(bucketKey);
				if (!set) { set = new Set(); buckets.set(bucketKey, set); }
				set.add(path);
			}
		}
		for (const paths of buckets.values()) {
			if (paths.size > 32) continue;
			const list = [...paths];
			for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) link(list[i]!, list[j]!, weight);
		}
	};
	group('tag', 0.75);
	// 别名：两篇文档具有相同别名时关联。
	const aliases = new Map<string, Set<string>>();
	for (const [path, meta] of allowed.metadata) {
		for (const alias of meta.aliases) {
			const normalized = alias.normalize('NFKC').trim().toLowerCase();
			if (!normalized) continue;
			let set = aliases.get(normalized);
			if (!set) { set = new Set(); aliases.set(normalized, set); }
			set.add(path);
		}
	}
	for (const paths of aliases.values()) {
		if (paths.size > 32) continue;
		const list = [...paths];
		for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) link(list[i]!, list[j]!, 1.75);
	}
	// 属性关联：相同键与相同标量/数组值。
	const propertyGroups = new Map<string, Set<string>>();
	const scalar = (value: unknown): string | undefined => {
		if (typeof value === 'string') return value.trim().toLowerCase() || undefined;
		if (typeof value === 'number' || typeof value === 'boolean') return String(value);
		if (Array.isArray(value) && value.every((item) => ['string', 'number', 'boolean'].includes(typeof item))) {
			return value.map((item) => String(item).trim().toLowerCase()).sort().join('|') || undefined;
		}
		return undefined;
	};
	for (const [path, meta] of allowed.metadata) {
		for (const [key, value] of Object.entries(meta.properties)) {
			const normalizedKey = key.normalize('NFKC').trim().toLowerCase();
			if (!normalizedKey) continue;
			const values = Array.isArray(value) ? value : [value];
			for (const item of values) {
				const valueText = scalar(item);
				if (!valueText) continue;
				const groupKey = normalizedKey + '=' + valueText;
				let set = propertyGroups.get(groupKey);
				if (!set) { set = new Set(); propertyGroups.set(groupKey, set); }
				set.add(path);
			}
		}
	}
	for (const paths of propertyGroups.values()) {
		if (paths.size > 16) continue;
		const list = [...paths];
		for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) link(list[i]!, list[j]!, 0.5);
	}
}

type ScoredChunk = {
	doc: KnowledgeDocumentRecord;
	chunk: ChunkRecord;
	points: KnowledgePointRecord[];
	entities: EntityRecord[];
	knowledgeScores: number[];
	titleScores: number[];
	pointScores: number[];
	originalScore?: number;
	lexicalScore: number;
	graphScore: number;
	seedScore: number;
	rerankScore: number;
	score: number;
	sources: Set<KnowledgeSearchHit['matchSources'][number]>;
};

function buildChunkLocatorLookup(deps: KnowledgeRetrievalDeps, allowed: AllowedContext): Map<string, ChunkRecord[]> {
	const chunks = new Map<string, ChunkRecord[]>();
	for (const path of allowed.paths) chunks.set(path, deps.db.getChunks(path));
	return chunks;
}

function chunkOfPoint(docPath: string, point: KnowledgePointRecord, chunks: Map<string, ChunkRecord[]>): ChunkRecord | undefined {
	const list = chunks.get(docPath) ?? [];
	if (point.chunkIndexes.length) {
		for (const index of point.chunkIndexes) {
			const hit = list.find((chunk) => chunk.index === index);
			if (hit) return hit;
		}
	}
	return list[0];
}

function buildHit(source: ScoredChunk): KnowledgeSearchHit {
	const pointScores = source.points.map((point) => ({
		key: point.key,
		title: point.title,
		summary: point.summary,
		category: point.category,
		keywords: point.keywords,
	}));
	return {
		documentPath: source.doc.path,
		documentTitle: source.doc.title,
		documentKind: source.doc.kind,
		chunkId: source.chunk.id,
		chunkIndex: source.chunk.index,
		contentHash: source.chunk.contentHash,
		documentVersion: source.doc.versionFingerprint,
		documentContentFingerprint: source.doc.contentFingerprint,
		locator: source.chunk.locator,
		headingPath: source.chunk.headingPath,
		...(source.chunk.blockIndexes.length ? { blockIndexes: [...source.chunk.blockIndexes] } : {}),
		text: source.chunk.text,
		score: 0,
		scores: {
			...(source.knowledgeScores.length ? { knowledgeVector: Math.max(...source.knowledgeScores) } : {}),
			...(source.titleScores.length ? { titleVector: Math.max(...source.titleScores) } : {}),
			...(source.originalScore !== undefined ? { vector: source.originalScore } : {}),
			...(source.lexicalScore ? { lexical: source.lexicalScore } : {}),
			...(source.graphScore ? { graph: source.graphScore } : {}),
			...(source.seedScore ? { entityVector: source.seedScore } : {}),
			...(source.rerankScore ? { rerank: source.rerankScore } : {}),
		},
		knowledgePoints: pointScores.slice(0, 4),
		entities: source.entities.slice(0, 6).map(({ key, name, type }) => ({ key, name, type })),
		matchSources: [...source.sources],
	};
}

function finishHits(scored: readonly ScoredChunk[], limit: number): KnowledgeSearchHit[] {
	const sorted = [...scored].sort((a, b) => b.score - a.score || a.doc.path.localeCompare(b.doc.path) || a.chunk.index - b.chunk.index);
	const seen = new Set<string>();
	const hits: KnowledgeSearchHit[] = [];
	for (const item of sorted) {
		const key = item.doc.path + '\0' + item.chunk.contentHash;
		if (seen.has(key)) continue;
		seen.add(key);
		const hit = buildHit(item);
		hit.score = item.score;
		hits.push(hit);
		if (hits.length >= limit) break;
	}
	return hits;
}

function errorReason(error: unknown, stage: 'embed' | 'entities' | 'rerank'): KnowledgeDegradedReason | 'aborted' {
	if (error instanceof KnowledgeError) {
		if (error.diagnostic.code === 'authorization-required') return stage === 'embed' ? 'embedding-unavailable' : 'deep-unauthorized';
		if (error.diagnostic.code === 'build-quota-exceeded') return 'budget-exhausted';
		if (error.diagnostic.code === 'cancelled') return 'aborted';
	}
	if (error instanceof Error && error.name === 'AbortError') return 'aborted';
	if (stage === 'embed') return 'query-embedding-failed';
	if (stage === 'entities') return 'deep-entities-failed';
	return 'deep-rerank-failed';
}

export async function runKnowledgeRetrieval(
	deps: KnowledgeRetrievalDeps,
	options: KnowledgeSearchOptions,
): Promise<KnowledgeSearchResult> {
	const startedAt = deps.now();
	const stages: KnowledgeSearchStage[] = [];
	const degraded: KnowledgeDegradedReason[] = [];
	let generation = deps.getGeneration();
	const initialAuthToken = deps.getAuthorizationToken ? deps.getAuthorizationToken() : undefined;
	const hasAuthToken = deps.getAuthorizationToken !== undefined;
	const mode: KnowledgeSearchMode = options.mode === 'deep' ? 'deep' : 'fast';
	const canContinue = () => options.canContinue === undefined || options.canContinue();
	const authOk = () => canContinue() && (deps.isAuthorized ? deps.isAuthorized() : true)
		&& (!hasAuthToken || deps.getAuthorizationToken!() === initialAuthToken);
	const indexing = () => ({ pending: deps.getPendingCount(), building: deps.getBuilding() });
	const authFailure = (): KnowledgeSearchResult => ({
		status: 'not-ready', mode, hits: [], receipt: null, durationMs: Math.max(0, deps.now() - startedAt),
		stages, degraded: [...degraded], generation: deps.getGeneration(), indexing: indexing(),
		diagnostic: { code: 'authorization-required', message: '知识库授权或接收方已变化，已停止返回结果。' },
	});
	let query: string;
	let limit: number;
	try {
		const parsed = checkQueryAndLimit(options.query, options.limit);
		query = parsed.query;
		limit = parsed.limit;
	} catch (error) {
		const diagnostic = error instanceof KnowledgeError ? error.diagnostic : { code: 'invalid-argument' as const, message: '检索参数无效。' };
		return {
			status: 'failed', mode, hits: [], receipt: null, durationMs: Math.max(0, deps.now() - startedAt),
			stages, degraded, generation, indexing: indexing(), diagnostic,
		};
	}
	const signal = options.signal ?? new AbortController().signal;
	const fail = (code: KnowledgeDiagnostic['code'], message: string): KnowledgeSearchResult => ({
		status: 'failed', mode, hits: [], receipt: null, durationMs: Math.max(0, deps.now() - startedAt),
		stages, degraded: [...degraded], generation: deps.getGeneration(), indexing: indexing(),
		diagnostic: { code, message },
	});
	if (signal.aborted) {
		return authOk() ? fail('cancelled', '检索已中止。') : authFailure();
	}
	if (!authOk()) return authFailure();
	try {
		const snapshotStarted = deps.now();
		let allowed = loadAllowed(deps, options.access);
		stages.push({ name: 'index-snapshot', durationMs: Math.max(0, deps.now() - snapshotStarted), candidates: allowed.paths.length });
		if (!allowed.paths.length) {
			return {
				status: 'no-hit', mode, hits: [], receipt: null, durationMs: Math.max(0, deps.now() - startedAt),
				stages, degraded, generation: deps.getGeneration(), indexing: indexing(),
			};
		}
		const refreshAllowedIfNeeded = (): boolean => {
			const current = deps.getGeneration();
			if (current !== generation) {
				generation = current;
				allowed = loadAllowed(deps, options.access);
				if (!degraded.includes('scope-changed')) degraded.push('scope-changed');
			}
			return allowed.paths.length > 0;
		};
		const boundaryOk = (): 'ok' | 'auth' | 'cancelled' => {
			if (!authOk()) return 'auth';
			if (signal.aborted) return 'cancelled';
			return 'ok';
		};

		// 1. 问题向量（失败降级为关键词，但授权失效时绝不降级泄漏原文）。
		let queryVector: Float32Array | undefined;
		const vectorModel = deps.getVectorModel();
		if (vectorModel) {
			const embedStarted = deps.now();
			const before = boundaryOk();
			if (before === 'auth') return authFailure();
			if (before === 'cancelled') return fail('cancelled', '检索已中止。');
			try {
				queryVector = await deps.hooks.embedQuery(query, signal);
				stages.push({ name: 'embed-query', durationMs: Math.max(0, deps.now() - embedStarted), detail: 'ok' });
			} catch (error) {
				const after = boundaryOk();
				if (after === 'auth') return authFailure();
				if (after === 'cancelled') return fail('cancelled', '检索已中止。');
				if (error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required') return authFailure();
				const reason = errorReason(error, 'embed');
				if (reason === 'aborted' || signal.aborted) return fail('cancelled', '检索已中止。');
				degraded.push(reason);
				stages.push({ name: 'embed-query', durationMs: Math.max(0, deps.now() - embedStarted), detail: 'degraded:' + reason });
			}
			const afterEmbed = boundaryOk();
			if (afterEmbed === 'auth') return authFailure();
			if (afterEmbed === 'cancelled') return fail('cancelled', '检索已中止。');
			if (!refreshAllowedIfNeeded()) {
				return {
					status: 'no-hit', mode, hits: [], receipt: null, durationMs: Math.max(0, deps.now() - startedAt),
					stages, degraded: [...new Set(degraded)], generation: deps.getGeneration(), indexing: indexing(),
				};
			}
		} else {
			degraded.push('embedding-unavailable');
		}

		// 2. 深度模式：抽取询问实体（失败回退，但授权失效时同样中止）。
		let queryEntities: string[] = [];
		if (mode === 'deep') {
			const entityStarted = deps.now();
			const before = boundaryOk();
			if (before === 'auth') return authFailure();
			if (before === 'cancelled') return fail('cancelled', '检索已中止。');
			try {
				queryEntities = await deps.hooks.extractQueryEntities(query, signal);
				stages.push({ name: 'deep-entities', durationMs: Math.max(0, deps.now() - entityStarted), candidates: queryEntities.length });
			} catch (error) {
				const after = boundaryOk();
				if (after === 'auth') return authFailure();
				if (after === 'cancelled') return fail('cancelled', '检索已中止。');
				if (error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required') return authFailure();
				const reason = errorReason(error, 'entities');
				if (reason === 'aborted' || signal.aborted) return fail('cancelled', '检索已中止。');
				degraded.push(reason);
				stages.push({ name: 'deep-entities', durationMs: Math.max(0, deps.now() - entityStarted), detail: 'degraded:' + reason });
			}
			const afterEntities = boundaryOk();
			if (afterEntities === 'auth') return authFailure();
			if (afterEntities === 'cancelled') return fail('cancelled', '检索已中止。');
			if (!refreshAllowedIfNeeded()) {
				return {
					status: 'no-hit', mode, hits: [], receipt: null, durationMs: Math.max(0, deps.now() - startedAt),
					stages, degraded: [...new Set(degraded)], generation: deps.getGeneration(), indexing: indexing(),
				};
			}
		}

		const beforeScore = boundaryOk();
		if (beforeScore === 'auth') return authFailure();
		if (beforeScore === 'cancelled') return fail('cancelled', '检索已中止。');
		if (!refreshAllowedIfNeeded()) {
			return {
				status: 'no-hit', mode, hits: [], receipt: null, durationMs: Math.max(0, deps.now() - startedAt),
				stages, degraded: [...new Set(degraded)], generation: deps.getGeneration(), indexing: indexing(),
			};
		}

		const result = await scoreRetrieval(deps, allowed, {
			query, limit, mode, access: options.access, queryVector, queryEntities, vectorModel,
			startedAt, stages, degraded, generation, signal,
			cursorValid: () => authOk() && !signal.aborted && deps.getGeneration() === generation,
			authStillValid: authOk,
		});
		if (!result) {
			if (!authOk()) return authFailure();
			if (signal.aborted) return fail('cancelled', '检索已中止。');
			return fail('cancelled', '检索期间范围或文档已变化，已放弃结果。');
		}
		if (!authOk()) return authFailure();
		return result;
	} catch (error) {
		if (!authOk()) return authFailure();
		if (error instanceof KnowledgeError) return fail(error.diagnostic.code, error.diagnostic.message);
		return fail('not-ready', '检索失败：' + (error instanceof Error ? error.name : 'unknown'));
	}
}

interface ScoreOptions {
	query: string;
	limit: number;
	mode: KnowledgeSearchMode;
	access?: KnowledgeRetrievalAccess;
	queryVector?: Float32Array;
	queryEntities: string[];
	vectorModel: string | null;
	startedAt: number;
	stages: KnowledgeSearchStage[];
	degraded: KnowledgeDegradedReason[];
	generation: number;
	signal: AbortSignal;
	cursorValid: () => boolean;
	authStillValid: () => boolean;
}

async function scoreRetrieval(
	deps: KnowledgeRetrievalDeps,
	allowed: AllowedContext,
	options: ScoreOptions,
): Promise<KnowledgeSearchResult | null> {
	const { query, limit, stages, degraded, generation, signal } = options;
	const allowedSet = new Set(allowed.paths);
	const verifyDoc = (documentPath: string, documentVersion: string): boolean => {
		if (!allowedSet.has(documentPath)) return false;
		if (!deps.isPathAllowed(documentPath) || !accessAllows(documentPath, options.access)) return false;
		const document = deps.db.getDocument(documentPath);
		return Boolean(document && document.status !== 'failed' && document.versionFingerprint === documentVersion
			&& (deps.isDocumentFresh?.(document) ?? true));
	};
	const chunksByDoc = buildChunkLocatorLookup(deps, allowed);
	const queryTokens = [...new Set(tokenizeSearchQuery(query))];
	const entityTokens = options.queryEntities.flatMap((entity) => tokenizeSearchQuery(entity));
	const allQueryTokens = [...new Set([...queryTokens, ...entityTokens])];

	// 关键词召回：中文 FTS 与标题/实体/摘要重叠。
	const keywordStarted = deps.now();
	const keywordMap = new Map<number, { chunkId: number; docPath: string; rank: number }>();
	for (const text of [query, ...options.queryEntities]) {
		const hits = deps.db.searchChunks(text, { docPaths: allowed.paths, limit: KEYWORD_CANDIDATE_LIMIT });
		for (const [index, hit] of hits.entries()) {
			if (!allowedSet.has(hit.documentPath)) continue;
			const rank = 1 / (1 + index);
			const existing = keywordMap.get(hit.chunkId);
			if (!existing || rank > existing.rank) keywordMap.set(hit.chunkId, { chunkId: hit.chunkId, docPath: hit.documentPath, rank });
		}
	}
	stages.push({ name: 'keyword-recall', durationMs: Math.max(0, deps.now() - keywordStarted), candidates: keywordMap.size });

	// 向量召回与预计算。
	const vectors = options.vectorModel && options.queryVector
		? deps.db.getVectorsForModel({ model: options.vectorModel, docPaths: allowed.paths })
		: [];
	const vectorStarted = deps.now();
	const entityRecall = new Map<string, number>();
	const titleRecall = new Map<string, number>();
	const relationRecall = new Map<string, number>();
	const pointVectorScore = new Map<string, number>();
	const chunkVectorScore = new Map<string, number>();
	let dimensionMismatch = false;
	const docSeedScore = new Map<string, number>();
	const seedEntityNames = new Map<string, number>();

	if (options.queryVector && vectors.length) {
		const queryVector = options.queryVector;
		const entityCosines: Array<{ key: string; docPath: string; score: number }> = [];
		const titleCosines: Array<{ key: string; docPath: string; score: number }> = [];
		const relationCosines: Array<{ key: string; docPath: string; score: number }> = [];
		for (const vector of vectors) {
			if (vector.vector.length !== queryVector.length) { dimensionMismatch = true; continue; }
			const score = cosine(queryVector, vector.vector);
			if (score === undefined) continue;
			const key = vector.documentPath + '\0' + vector.ownerKey;
			switch (vector.kind) {
				case 'entity': entityCosines.push({ key, docPath: vector.documentPath, score }); break;
				case 'title': titleCosines.push({ key, docPath: vector.documentPath, score }); break;
				case 'relation': relationCosines.push({ key, docPath: vector.documentPath, score }); break;
				case 'knowledge': pointVectorScore.set(key, score); break;
				case 'original': chunkVectorScore.set(key, score); break;
			}
		}
		if (dimensionMismatch) degraded.push('vector-dimension-mismatch');
		const applyRecall = (
			list: readonly { key: string; docPath: string; score: number }[],
			target: Map<string, number>,
		) => {
			const floor = recallFloor(list.map((item) => item.score));
			for (const item of [...list].sort((a, b) => b.score - a.score).slice(0, RECALL_LIMIT)) {
				if (item.score >= floor) target.set(item.key, item.score);
			}
		};
		applyRecall(entityCosines, entityRecall);
		applyRecall(titleCosines, titleRecall);
		applyRecall(relationCosines, relationRecall);
		// 内容/原文向量同样按相对阈值过滤，避免无关问题因噪声余弦命中。
		const contentFloor = recallFloor([...pointVectorScore.values()]);
		for (const [key, score] of pointVectorScore) {
			if (score < contentFloor) pointVectorScore.delete(key);
		}
		const chunkFloor = recallFloor([...chunkVectorScore.values()]);
		for (const [key, score] of chunkVectorScore) {
			if (score < chunkFloor) chunkVectorScore.delete(key);
		}
	}
	stages.push({
		name: 'entity-title-recall',
		durationMs: Math.max(0, deps.now() - vectorStarted),
		candidates: entityRecall.size + titleRecall.size,
		...(vectors.length || options.queryVector ? {} : { detail: 'keyword-only' }),
	});
	if (options.queryVector && !vectors.length) degraded.push('index-incomplete');

	// 图扩展：种子文档 + 共同实体/双链/别名/标签/属性一层扩展，限量。
	const graphStarted = deps.now();
	const seedDocs = new Set<string>();
	for (const [key, score] of entityRecall) {
		const [docPath] = key.split('\0');
		if (!docPath) continue;
		seedDocs.add(docPath);
		docSeedScore.set(docPath, Math.max(docSeedScore.get(docPath) ?? 0, score));
		const entity = allowed.entitiesByKey.get(key);
		if (entity) seedEntityNames.set(entity.name.normalize('NFKC').trim().toLowerCase(), Math.max(seedEntityNames.get(entity.name.normalize('NFKC').trim().toLowerCase()) ?? 0, score));
	}
	for (const [key, score] of titleRecall) {
		const [docPath] = key.split('\0');
		if (!docPath) continue;
		seedDocs.add(docPath);
		docSeedScore.set(docPath, Math.max(docSeedScore.get(docPath) ?? 0, score));
	}
	for (const [key, score] of relationRecall) {
		const [docPath] = key.split('\0');
		if (!docPath) continue;
		seedDocs.add(docPath);
		docSeedScore.set(docPath, Math.max(docSeedScore.get(docPath) ?? 0, score * 0.8));
	}
	for (const entry of keywordMap.values()) {
		if (!allowed.docs.has(entry.docPath)) continue;
		seedDocs.add(entry.docPath);
		docSeedScore.set(entry.docPath, Math.max(docSeedScore.get(entry.docPath) ?? 0, entry.rank * 0.8));
	}
	// 关键词重叠（标题/知识点/实体）补充种子。
	const pointsByDoc = new Map<string, KnowledgePointRecord[]>();
	for (const point of allowed.points) {
		let list = pointsByDoc.get(point.documentPath);
		if (!list) { list = []; pointsByDoc.set(point.documentPath, list); }
		list.push(point);
		const pointText = [point.title, point.summary ?? '', point.category ?? '', point.keywords.join(' ')].join(' ');
		const overlap = Math.max(lexicalOverlap(allQueryTokens, pointText), lexicalOverlap(allQueryTokens, point.title));
		if (overlap >= 0.34) {
			seedDocs.add(point.documentPath);
			docSeedScore.set(point.documentPath, Math.max(docSeedScore.get(point.documentPath) ?? 0, overlap * 0.7));
		}
	}
	for (const entity of allowed.entities) {
		const text = [entity.name, entity.aliases.join(' '), entity.description ?? ''].join(' ');
		const overlap = Math.max(lexicalOverlap(allQueryTokens, text), lexicalOverlap(allQueryTokens, entity.name));
		if (overlap >= 0.34) {
			seedDocs.add(entity.documentPath);
			docSeedScore.set(entity.documentPath, Math.max(docSeedScore.get(entity.documentPath) ?? 0, overlap * 0.7));
			seedEntityNames.set(entity.name.normalize('NFKC').trim().toLowerCase(), Math.max(
				seedEntityNames.get(entity.name.normalize('NFKC').trim().toLowerCase()) ?? 0, overlap,
			));
		}
	}
	for (const [path, doc] of allowed.docs) {
		const overlap = lexicalOverlap(allQueryTokens, doc.title);
		if (overlap >= 0.5) {
			seedDocs.add(path);
			docSeedScore.set(path, Math.max(docSeedScore.get(path) ?? 0, overlap * 0.5));
		}
	}

	const edges = resolveWikilinkTargets(allowed.metadata, allowed.docs);
	addAssociationEdges(allowed, edges);
	// 当前文档实体也作为共同实体关联。
	const entityDocs = new Map<string, Set<string>>();
	for (const entity of allowed.entities) {
		const normalized = entity.name.normalize('NFKC').trim().toLowerCase();
		let set = entityDocs.get(normalized);
		if (!set) { set = new Set(); entityDocs.set(normalized, set); }
		set.add(entity.documentPath);
	}
	for (const paths of entityDocs.values()) {
		if (paths.size > 64) continue;
		const list = [...paths];
		for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
			if (list[i] === list[j]) continue;
			for (const [from, to] of [[list[i]!, list[j]!], [list[j]!, list[i]!]] as const) {
				let row = edges.get(from);
				if (!row) { row = new Map(); edges.set(from, row); }
				row.set(to, (row.get(to) ?? 0) + 1.25);
			}
		}
	}
	// 实体召回直接命中（种子实体名）也建立关联：种子文档包含同名的实体已通过上方共同实体覆盖。
	const expansionScores = new Map<string, number>();
	for (const seedPath of seedDocs) {
		const weight = Math.max(0.25, docSeedScore.get(seedPath) ?? 0.25);
		for (const [neighbor, edgeWeight] of edges.get(seedPath) ?? []) {
			if (!allowedSet.has(neighbor)) continue;
			expansionScores.set(neighbor, (expansionScores.get(neighbor) ?? 0) + weight * edgeWeight);
		}
	}
	const expandedDocs = [...expansionScores.entries()]
		.filter(([path]) => !seedDocs.has(path))
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, EXPAND_DOCS_LIMIT);
	const graphBoost = new Map<string, number>();
	for (const [path, score] of expansionScores) graphBoost.set(path, Math.min(1, score / 2));
	const candidateDocs = new Set<string>([...seedDocs, ...expandedDocs.map(([path]) => path)]);
	// 没有种子时用知识点内容向量兜底选文档。
	if (!candidateDocs.size && options.queryVector) {
		const best = [...pointVectorScore.entries()]
			.map(([key, score]) => ({ docPath: key.split('\0')[0]!, score }))
			.filter((item) => item.score > 0.25)
			.sort((a, b) => b.score - a.score)
			.slice(0, 8);
		for (const item of best) if (allowedSet.has(item.docPath)) candidateDocs.add(item.docPath);
	}
	stages.push({
		name: 'graph-expand',
		durationMs: Math.max(0, deps.now() - graphStarted),
		candidates: candidateDocs.size,
		detail: expandedDocs.length ? `expanded:${expandedDocs.length}` : undefined,
	});

	// 内容向量排序 → 映射回原文。
	const contentStarted = deps.now();
	const scored = new Map<string, ScoredChunk>();
	const ensureChunk = (docPath: string, chunk: ChunkRecord): ScoredChunk | undefined => {
		const doc = allowed.docs.get(docPath);
		if (!doc) return undefined;
		const key = docPath + '\0' + chunk.index;
		let item = scored.get(key);
		if (!item) {
			item = {
				doc, chunk, points: [], entities: [], knowledgeScores: [], titleScores: [], pointScores: [],
				lexicalScore: 0, graphScore: graphBoost.get(docPath) ?? 0,
				seedScore: docSeedScore.get(docPath) ?? 0, rerankScore: 0, score: 0, sources: new Set(),
			};
			if ((graphBoost.get(docPath) ?? 0) > 0) item.sources.add('graph');
			scored.set(key, item);
		}
		return item;
	};

	// 关键词命中的片段优先纳入。
	for (const entry of keywordMap.values()) {
		if (!allowedSet.has(entry.docPath)) continue;
		for (const chunk of chunksByDoc.get(entry.docPath) ?? []) {
			if (chunk.id !== entry.chunkId) continue;
			const item = ensureChunk(entry.docPath, chunk);
			if (!item) continue;
			item.lexicalScore = Math.max(item.lexicalScore, entry.rank);
			item.sources.add('keyword');
		}
	}

	// 候选知识点按内容向量 + 关键词排序，映射到原文片段。
	type PointCandidate = { point: KnowledgePointRecord; score: number; knowledge: number; title: number; lexical: number };
	const pointCandidates: PointCandidate[] = [];
	for (const docPath of candidateDocs) {
		for (const point of pointsByDoc.get(docPath) ?? []) {
			const key = docPath + '\0' + point.key;
			const knowledge = pointVectorScore.get(key) ?? 0;
			const title = Math.max(0, titleRecall.get(key) ?? 0);
			const pointText = [point.title, point.summary ?? '', point.category ?? '', point.keywords.join(' ')].join(' ');
			const lexical = Math.max(lexicalOverlap(allQueryTokens, pointText), lexicalOverlap(allQueryTokens, point.title));
			if (!knowledge && !title && lexical <= 0 && !(graphBoost.get(docPath) ?? 0)) continue;
			const score = knowledge * 0.55 + title * 0.2 + lexical * 0.18 + Math.min(1, graphBoost.get(docPath) ?? 0) * 0.07;
			if (score <= 0.005) continue;
			pointCandidates.push({ point, score, knowledge: Math.max(0, knowledge), title, lexical });
		}
	}
	pointCandidates.sort((a, b) => b.score - a.score || a.point.documentPath.localeCompare(b.point.documentPath) || a.point.key.localeCompare(b.point.key));
	const maxPoints = Math.max(limit * 4, 16);
	for (const candidate of pointCandidates.slice(0, maxPoints)) {
		const chunk = chunkOfPoint(candidate.point.documentPath, candidate.point, chunksByDoc);
		if (!chunk) continue;
		const item = ensureChunk(candidate.point.documentPath, chunk);
		if (!item) continue;
		item.points.push(candidate.point);
		item.knowledgeScores.push(candidate.knowledge);
		item.pointScores.push(candidate.score);
		if (candidate.title) item.titleScores.push(candidate.title);
		item.lexicalScore = Math.max(item.lexicalScore, candidate.lexical);
		if (candidate.knowledge) item.sources.add('knowledge');
		if (candidate.title) item.sources.add('title');
		if (candidate.lexical) item.sources.add('keyword');
		// 同一片段的实体（按来源指纹）。
		for (const entity of allowed.entities) {
			if (entity.documentPath === candidate.point.documentPath && entity.metadata?.sourceHash === chunk.contentHash
				&& !item.entities.some((existing) => existing.key === entity.key)) item.entities.push(entity);
		}
	}

	// 原文向量补充候选（候选文档内的所有片段）。
	for (const docPath of candidateDocs) {
		for (const chunk of chunksByDoc.get(docPath) ?? []) {
			const vectorScore = chunkVectorScore.get(docPath + '\0' + chunk.contentHash);
			if (vectorScore === undefined && !scored.has(docPath + '\0' + chunk.index)) continue;
			const item = ensureChunk(docPath, chunk);
			if (!item) continue;
			if (vectorScore !== undefined) {
				item.originalScore = Math.max(item.originalScore ?? -Infinity, vectorScore) === -Infinity ? undefined : Math.max(item.originalScore ?? -Infinity, vectorScore);
				item.sources.add('chunk-vector');
			}
		}
	}

	const totalScore = (item: ScoredChunk): number => {
		const point = item.pointScores.length ? Math.max(...item.pointScores) : 0;
		const original = Math.max(0, item.originalScore ?? 0);
		const lexical = Math.max(0, Math.min(1, item.lexicalScore));
		const graph = Math.max(0, Math.min(1, item.graphScore));
		const seed = Math.max(0, Math.min(1, item.seedScore));
		return point * 0.6 + original * 0.22 + lexical * 0.1 + graph * 0.05 + seed * 0.03;
	};
	for (const item of scored.values()) item.score = totalScore(item);

	// 向量可用但候选不足：按原文向量跨允许范围补充。
	const minWanted = Math.min(limit, 10);
	if (scored.size < minWanted && options.queryVector) {
		const supplements = [...chunkVectorScore.entries()]
			.map(([key, score]) => {
				const separator = key.indexOf('\0');
				return { docPath: key.slice(0, separator), contentHash: key.slice(separator + 1), score };
			})
			.filter((entry) => allowedSet.has(entry.docPath) && entry.score > 0)
			.sort((a, b) => b.score - a.score);
		for (const entry of supplements.slice(0, minWanted * 2)) {
			const chunks = (chunksByDoc.get(entry.docPath) ?? []).filter((chunk) => chunk.contentHash === entry.contentHash);
			for (const chunk of chunks) {
				const item = ensureChunk(entry.docPath, chunk);
				if (!item) continue;
				item.originalScore = Math.max(item.originalScore ?? -Infinity, entry.score);
				item.sources.add('chunk-vector');
				item.score = totalScore(item);
			}
		}
	}

	// 仍无候选时退回关键词兜底；同样只能返回仍与真实文件一致的结果。
	if (!scored.size) {
		if (!options.cursorValid()) return null;
		const fallback = keywordFallback(deps, query, limit, options.access, options.startedAt, stages, degraded, options.queryEntities);
		if (!options.cursorValid()) return null;
		const fresh = fallback.hits.filter((hit) => verifyDoc(hit.documentPath, hit.documentVersion));
		fallback.hits = fresh;
		if (!fresh.length) fallback.status = 'no-hit';
		return { ...fallback, mode: options.mode, generation: deps.getGeneration() };
	}

	let hits = finishHits([...scored.values()], limit);
	stages.push({ name: 'content-rank', durationMs: Math.max(0, deps.now() - contentStarted), candidates: scored.size });

	// 深度模式：候选标题/摘要重排序，可回退。
	if (options.mode === 'deep') {
		if (!options.cursorValid()) return null;
		// 发出重排请求前再次核验调用方权限、文档范围与版本，被排除或已变化的文档不得进入请求。
		hits = hits.filter((hit) => verifyDoc(hit.documentPath, hit.documentVersion));
		if (hits.length > 1) {
			const rerankStarted = deps.now();
			const pool = hits.slice(0, Math.min(hits.length, RERANK_CANDIDATES));
			const candidates = pool.map((hit) => {
				const point = hit.knowledgePoints[0];
				return {
					title: point?.title ?? hit.documentTitle,
					summary: point?.summary ?? hit.headingPath.join(' › '),
					documentPath: hit.documentPath,
					documentVersion: hit.documentVersion,
				};
			});
			const validate = () => options.cursorValid()
				&& pool.every((hit) => verifyDoc(hit.documentPath, hit.documentVersion));
			try {
				const ranking = await deps.hooks.rerank(query, candidates, signal, validate);
				if (!options.cursorValid()) return null;
				const order = new Map(ranking.map((index, position) => [index, position]));
				const reranked = pool.map((hit, index) => {
					const position = order.get(index) ?? index;
					const boost = 1 - position / Math.max(1, pool.length - 1);
					return { ...hit, score: hit.score + boost, scores: { ...hit.scores, rerank: 1 - position / Math.max(1, pool.length - 1) }, matchSources: [...new Set([...hit.matchSources, 'rerank' as const])] };
				}).sort((a, b) => b.score - a.score || a.documentPath.localeCompare(b.documentPath) || a.chunkIndex - b.chunkIndex);
				hits = [...reranked, ...hits.slice(pool.length)].slice(0, limit);
				stages.push({ name: 'deep-rerank', durationMs: Math.max(0, deps.now() - rerankStarted), candidates: pool.length, detail: 'ok' });
			} catch (error) {
				if (!options.cursorValid()) return null;
				if (error instanceof KnowledgeError && error.diagnostic.code === 'authorization-required' && !options.authStillValid()) return null;
				const reason = errorReason(error, 'rerank');
				if (reason === 'aborted' || signal.aborted) return null;
				degraded.push(reason);
				stages.push({ name: 'deep-rerank', durationMs: Math.max(0, deps.now() - rerankStarted), detail: 'degraded:' + reason });
			}
		}
	}

	// 最终边界复核：深度重排等待模型期间可能发生范围变化或文件更新，过期/越界结果一律丢弃。
	if (!options.cursorValid()) return null;
	hits = hits.filter((hit) => verifyDoc(hit.documentPath, hit.documentVersion));

	const finalDegraded = [...new Set(degraded)];
	if (deps.getGeneration() !== generation && !finalDegraded.includes('scope-changed')) finalDegraded.push('scope-changed');
	if ((!options.queryVector || !vectors.length) && !finalDegraded.includes('keyword-only')) finalDegraded.push('keyword-only');
	return {
		status: hits.length ? 'ok' : 'no-hit',
		mode: options.mode,
		hits,
		receipt: null,
		durationMs: Math.max(0, deps.now() - options.startedAt),
		stages,
		degraded: finalDegraded,
		generation: deps.getGeneration(),
		indexing: { pending: deps.getPendingCount(), building: deps.getBuilding() },
	};
}

export function createSearchReceipt(input: {
	query: string;
	mode: KnowledgeSearchMode;
	generation: number;
	hits: readonly KnowledgeSearchHit[];
	at?: number;
}): KnowledgeSearchReceipt {
	return {
		version: 1,
		at: input.at ?? Date.now(),
		mode: input.mode,
		query: input.query,
		generation: input.generation,
		items: input.hits.map((hit) => ({
			documentPath: hit.documentPath,
			documentVersion: hit.documentVersion,
			chunkIndex: hit.chunkIndex,
			contentHash: hit.contentHash,
			knowledgePointKeys: hit.knowledgePoints.map((point) => point.key),
		})),
	};
}

function isReceiptItem(value: unknown): value is KnowledgeSearchReceiptItem {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	return typeof item.documentPath === 'string' && typeof item.documentVersion === 'string'
		&& typeof item.chunkIndex === 'number' && Number.isInteger(item.chunkIndex) && item.chunkIndex >= 0
		&& typeof item.contentHash === 'string' && item.contentHash.length > 0
		&& Array.isArray(item.knowledgePointKeys) && item.knowledgePointKeys.every((key) => typeof key === 'string');
}

export function parseSearchReceipt(raw: unknown): KnowledgeSearchReceipt | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const value = raw as Record<string, unknown>;
	if (value.version !== 1 || typeof value.at !== 'number' || !Number.isFinite(value.at)) return null;
	if (value.mode !== 'fast' && value.mode !== 'deep') return null;
	if (typeof value.query !== 'string' || typeof value.generation !== 'number' || !Number.isInteger(value.generation)) return null;
	if (!Array.isArray(value.items) || !value.items.every(isReceiptItem)) return null;
	return {
		version: 1,
		at: value.at,
		mode: value.mode,
		query: value.query,
		generation: value.generation,
		items: value.items.map((item) => ({
			documentPath: item.documentPath,
			documentVersion: item.documentVersion,
			chunkIndex: item.chunkIndex,
			contentHash: item.contentHash,
			knowledgePointKeys: [...item.knowledgePointKeys],
		})),
	};
}

export interface KnowledgeReceiptVerifyDeps {
	db: KnowledgeDatabase;
	getExtractorId(): string | null;
	isPathAllowed(documentPath: string): boolean;
	now(): number;
	/** 对照真实文件检查索引版本是否仍然有效；缺省视为有效（兼容纯离线单测）。 */
	sourceState?(doc: KnowledgeDocumentRecord): 'ok' | 'changed' | 'removed';
}

/** 以不含原文的回执重新核对当前索引，只返回仍然有效的片段。 */
export function verifySearchReceipt(
	raw: unknown,
	deps: KnowledgeReceiptVerifyDeps,
	access?: KnowledgeRetrievalAccess,
): KnowledgeReceiptReadResult {
	const startedAt = deps.now();
	const receipt = parseSearchReceipt(raw);
	if (!receipt) {
		return {
			status: 'failed', items: [], durationMs: Math.max(0, deps.now() - startedAt),
			diagnostic: { code: 'invalid-argument', message: '检索回执格式无效。' },
		};
	}
	const extractor = deps.getExtractorId();
	const items: KnowledgeReceiptReadItem[] = [];
	for (const item of receipt.items) {
		const base = {
			documentPath: item.documentPath,
			chunkIndex: item.chunkIndex,
			contentHash: item.contentHash,
			documentVersion: item.documentVersion,
		};
		if (!deps.isPathAllowed(item.documentPath) || !accessAllows(item.documentPath, access)) {
			items.push({ ...base, state: 'unauthorized' });
			continue;
		}
		const doc = deps.db.getDocument(item.documentPath);
		if (!doc) {
			items.push({ ...base, state: 'removed' });
			continue;
		}
		if (doc.status === 'failed' || doc.versionFingerprint !== item.documentVersion) {
			items.push({ ...base, state: 'changed' });
			continue;
		}
		// 文件事件可能尚未触发：逐项 lstat 真实文件，变化、缺失或链接立即丢弃旧原文。
		const source = deps.sourceState?.(doc) ?? 'ok';
		if (source !== 'ok') {
			items.push({ ...base, state: source });
			continue;
		}
		const chunk = deps.db.getChunks(doc.path).find((entry) => entry.index === item.chunkIndex);
		if (!chunk || chunk.contentHash !== item.contentHash) {
			items.push({ ...base, state: 'changed' });
			continue;
		}
		const hit = emptyHit(doc, chunk);
		hit.score = 1;
		hit.scores = {};
		hit.matchSources = [];
		if (extractor !== null) {
			const points = deps.db.listKnowledgePoints({ docPaths: [doc.path] }).filter((point) =>
				point.metadata?.extractor === extractor && (point.chunkIndexes.includes(chunk.index)
					|| (point.chunkIndexes.length === 0 && chunk.index === 0)));
			hit.knowledgePoints = points.slice(0, 4).map((point) => ({
				key: point.key, title: point.title, summary: point.summary, category: point.category, keywords: point.keywords,
			}));
			hit.entities = deps.db.listEntities({ docPaths: [doc.path] }).filter((entity) =>
				entity.metadata?.extractor === extractor && entity.metadata?.sourceHash === chunk.contentHash)
				.slice(0, 6).map(({ key, name, type }) => ({ key, name, type }));
		}
		items.push({ ...base, state: 'verified', hit });
	}
	const verified = items.some((item) => item.state === 'verified');
	return {
		status: verified ? 'ok' : 'no-hit',
		items,
		durationMs: Math.max(0, deps.now() - startedAt),
	};
}
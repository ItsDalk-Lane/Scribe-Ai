import { normalizeDirectoryPath, normalizeVaultRelativePath } from './formats';
import { pathPrefixFilter } from './records';
import { knowledgeError, type ChunkLocator, type ChunkSearchHit, type ChunkSearchOptions, type KnowledgeDocumentKind, type SearchMode } from './types';
import type { SqliteDatabase, SqliteParameter } from './sqlite';

const MAX_QUERY_TOKENS = 64;
const MAX_FREQUENCY = 16;
const MAX_TERM_LENGTH = 64;
const MAX_LIMIT = 500;
const MAX_PATHS_PER_QUERY = 300;
const HAN_RUN = /[\p{Script=Han}]+|[\p{Script=Latin}\p{N}]+/gu;

function hanTokens(run: string, includeUnigrams: boolean): string[] {
	const chars = Array.from(run);
	const tokens: string[] = [];
	if (chars.length === 1) {
		tokens.push(chars[0]!);
		return tokens;
	}
	if (includeUnigrams) for (const ch of chars) tokens.push(ch);
	for (let i = 1; i < chars.length; i++) tokens.push(chars[i - 1]! + chars[i]!);
	return tokens;
}

function latinTokens(piece: string): string[] {
	const clipped = piece.slice(0, MAX_TERM_LENGTH);
	if (!clipped) return [];
	const tokens = [clipped];
	if (/[._-]/u.test(clipped)) {
		for (const part of clipped.split(/[._-]+/u)) {
			if (part.length > 1 && part.length <= MAX_TERM_LENGTH) tokens.push(part);
		}
	}
	return tokens;
}

/** 建索引用分词：中文单字与二元词，英文/数字按词。 */
export function tokenizeSearchText(text: string): string[] {
	const normalized = text.normalize('NFKC').toLowerCase();
	const tokens: string[] = [];
	for (const match of normalized.matchAll(HAN_RUN)) {
		const piece = match[0];
		if (/^\p{Script=Han}/u.test(piece)) tokens.push(...hanTokens(piece, true));
		else tokens.push(...latinTokens(piece));
	}
	return tokens;
}

/** 查询用分词：中文连续串按二元词（单字查询保留单字），英文/数字按词。 */
export function tokenizeSearchQuery(query: string): string[] {
	const normalized = query.normalize('NFKC').toLowerCase();
	const tokens: string[] = [];
	for (const match of normalized.matchAll(HAN_RUN)) {
		const piece = match[0];
		if (/^\p{Script=Han}/u.test(piece)) tokens.push(...hanTokens(piece, false));
		else tokens.push(...latinTokens(piece));
	}
	return tokens;
}

function termFrequencies(text: string): Map<string, number> {
	const frequencies = new Map<string, number>();
	for (const token of tokenizeSearchText(text)) {
		if (!token) continue;
		frequencies.set(token, Math.min(MAX_FREQUENCY, (frequencies.get(token) ?? 0) + 1));
	}
	return frequencies;
}

function asString(value: unknown): string {
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
	return '';
}

function isArrayValue(value: unknown): boolean {
	return Array.isArray(value);
}

function asNumber(value: unknown): number {
	return typeof value === 'number' ? value : Number(value) || 0;
}

function parseJson<T>(value: unknown, fallback: T): T {
	if (typeof value !== 'string') return fallback;
	try {
		return JSON.parse(value) as T;
	} catch {
		return fallback;
	}
}

export class KnowledgeSearchIndex {
	constructor(private readonly db: SqliteDatabase, readonly mode: SearchMode) {}

	indexChunk(chunkId: number, text: string, headingPath: readonly string[], title: string): void {
		const frequencies = termFrequencies([title, headingPath.join(' '), text].filter(Boolean).join('\n'));
		if (!frequencies.size) return;
		if (this.mode === 'fts5') {
			const tokens: string[] = [];
			for (const [term, frequency] of frequencies) for (let i = 0; i < frequency; i++) tokens.push(term);
			this.db.prepare('INSERT INTO chunk_fts(rowid, tokens) VALUES (?, ?)').run(chunkId, tokens.join(' '));
		} else {
			const statement = this.db.prepare('INSERT INTO chunk_terms(term, chunk_id, freq) VALUES (?, ?, ?)');
			for (const [term, frequency] of frequencies) statement.run(term, chunkId, frequency);
		}
	}

	removeDocument(docId: string): void {
		if (this.mode === 'fts5') {
			const rows = this.db.prepare('SELECT id FROM chunks WHERE doc_id = ?').all(docId);
			const remove = this.db.prepare('DELETE FROM chunk_fts WHERE rowid = ?');
			for (const row of rows) remove.run(asNumber(row.id));
		} else {
			this.db.prepare('DELETE FROM chunk_terms WHERE chunk_id IN (SELECT id FROM chunks WHERE doc_id = ?)').run(docId);
		}
	}

	clear(): void {
		if (this.mode === 'fts5') this.db.exec('DELETE FROM chunk_fts');
		else this.db.exec('DELETE FROM chunk_terms');
	}

	private rowToHit(row: Record<string, unknown>): ChunkSearchHit {
		const documentPath = asString(row.doc_id);
		const locator = parseJson<ChunkLocator>(row.locator, { path: documentPath });
		return {
			chunkId: asNumber(row.chunk_id),
			documentPath,
			documentTitle: asString(row.document_title),
			documentKind: asString(row.document_kind) as KnowledgeDocumentKind,
			chunkIndex: asNumber(row.chunk_index),
			text: asString(row.text),
			contentHash: asString(row.content_hash),
			locator: locator && typeof locator === 'object' ? locator : { path: documentPath },
			headingPath: parseJson<string[]>(row.heading_path, []),
			score: asNumber(row.score),
		};
	}

	private buildFilters(options: {
		docPathPrefix?: string;
		documentKind?: KnowledgeDocumentKind;
		docPaths?: readonly string[];
	}): { sql: string; params: SqliteParameter[] } {
		let sql = '';
		const params: SqliteParameter[] = [];
		if (options.docPathPrefix) {
			const filter = pathPrefixFilter('d.id', options.docPathPrefix);
			sql += ' AND ' + filter.sql;
			params.push(...filter.params);
		}
		if (options.documentKind) {
			sql += ' AND d.kind = ?';
			params.push(options.documentKind);
		}
		if (options.docPaths) {
			sql += ` AND c.doc_id IN (${options.docPaths.map(() => '?').join(', ')})`;
			params.push(...options.docPaths);
		}
		return { sql, params };
	}

	private searchFts5(tokens: readonly string[], limit: number, filter: { sql: string; params: SqliteParameter[] }): ChunkSearchHit[] {
		const match = tokens.map((token) => '"' + token.replace(/"/gu, '""') + '"').join(' OR ');
		const rows = this.db.prepare(
			`SELECT c.id AS chunk_id, c.doc_id, c.chunk_index, c.text, c.content_hash, c.locator, c.heading_path,
				d.title AS document_title, d.kind AS document_kind, bm25(chunk_fts) AS rank
			FROM chunk_fts
			JOIN chunks c ON c.id = chunk_fts.rowid
			JOIN documents d ON d.id = c.doc_id
			WHERE chunk_fts MATCH ?${filter.sql}
			ORDER BY rank ASC, c.id ASC
			LIMIT ?`,
		).all(match, ...filter.params, limit);
		return rows.map((row) => this.rowToHit({ ...row, score: -asNumber(row.rank) }));
	}

	private searchTerms(tokens: readonly string[], limit: number, filter: { sql: string; params: SqliteParameter[] }): ChunkSearchHit[] {
		const rows = this.db.prepare(
			`SELECT c.id AS chunk_id, c.doc_id, c.chunk_index, c.text, c.content_hash, c.locator, c.heading_path,
				d.title AS document_title, d.kind AS document_kind,
				COUNT(DISTINCT ct.term) AS matched, SUM(ct.freq) AS freq
			FROM chunk_terms ct
			JOIN chunks c ON c.id = ct.chunk_id
			JOIN documents d ON d.id = c.doc_id
			WHERE ct.term IN (${tokens.map(() => '?').join(', ')})${filter.sql}
			GROUP BY c.id
			ORDER BY matched DESC, freq DESC, c.id ASC
			LIMIT ?`,
		).all(...tokens, ...filter.params, limit);
		return rows.map((row) => this.rowToHit({ ...row, score: asNumber(row.matched) * 1000 + asNumber(row.freq) }));
	}

	search(query: string, options: ChunkSearchOptions = {}): ChunkSearchHit[] {
		if (typeof query !== 'string') throw knowledgeError('invalid-argument', '检索关键词必须是文字。');
		const limit = options.limit ?? 10;
		if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
			throw knowledgeError('invalid-argument', `检索数量必须在 1 到 ${MAX_LIMIT} 之间。`);
		}
		let prefix: string | undefined;
		if (options.docPathPrefix !== undefined) {
			prefix = normalizeDirectoryPath(options.docPathPrefix);
			if (prefix === undefined) throw knowledgeError('invalid-argument', '检索范围目录必须是库内相对路径。');
		}
		let docPaths: string[] | undefined;
		if (options.docPaths !== undefined) {
			if (!isArrayValue(options.docPaths)) throw knowledgeError('invalid-argument', 'docPaths 必须是路径数组。');
			docPaths = [];
			for (const raw of options.docPaths) {
				const normalized = normalizeVaultRelativePath(raw);
				if (normalized === undefined) throw knowledgeError('invalid-argument', '检索路径无效：' + String(raw));
				if (!docPaths.includes(normalized)) docPaths.push(normalized);
			}
			if (!docPaths.length) return [];
		}
		if (options.documentKind !== undefined && !['markdown', 'text', 'pdf', 'docx', 'xlsx'].includes(options.documentKind)) {
			throw knowledgeError('invalid-argument', '检索的文档类别无效。');
		}
		const tokens = [...new Set(tokenizeSearchQuery(query))].slice(0, MAX_QUERY_TOKENS);
		if (!tokens.length) return [];
		const base = { docPathPrefix: prefix, documentKind: options.documentKind };
		const search = (paths?: readonly string[], take = limit): ChunkSearchHit[] => {
			const filter = this.buildFilters({ ...base, docPaths: paths });
			return this.mode === 'fts5' ? this.searchFts5(tokens, take, filter) : this.searchTerms(tokens, take, filter);
		};
		if (!docPaths) return search(undefined);
		if (docPaths.length <= MAX_PATHS_PER_QUERY) return search(docPaths);
		const merged = new Map<number, ChunkSearchHit>();
		for (let offset = 0; offset < docPaths.length; offset += MAX_PATHS_PER_QUERY) {
			for (const hit of search(docPaths.slice(offset, offset + MAX_PATHS_PER_QUERY))) {
				const existing = merged.get(hit.chunkId);
				if (!existing || hit.score > existing.score) merged.set(hit.chunkId, hit);
			}
		}
		return [...merged.values()]
			.sort((a, b) => b.score - a.score || a.chunkId - b.chunkId)
			.slice(0, limit);
	}
}
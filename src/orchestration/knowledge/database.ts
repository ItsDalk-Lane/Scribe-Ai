import {
	clearFailureRecords,
	createBuildJob,
	finishBuildJob,
	getBuildJob,
	listBuildJobs,
	listFailureRecords,
	listUsageRecords,
	recordFailureRecord,
	recordUsageRecord,
	updateBuildJob,
} from './buildStore';
import { normalizeDirectoryPath } from './formats';
import {
	decodeVector,
	encodeVector,
	entityContentHash,
	knowledgePointContentHash,
	relationContentHash,
	titleContentHash,
} from './hashing';
import {
	DOCUMENT_KINDS,
	VECTOR_KINDS,
	asNullableNumber,
	asNullableString,
	asNumber,
	asString,
	emptyMetadata,
	isArrayValue,
	jsonStringify,
	mapDocument,
	normalizeMetadata,
	parseJson,
	pathPrefixFilter,
	requireDocPath,
	requireNonEmptyString,
	validateChunks,
	validateDescriptor,
	validateGraph,
	type NormalizedGraph,
	type StoredVectorRow,
} from './records';
import { KnowledgeSearchIndex } from './search';
import type { SqliteDatabase, SqliteParameter } from './sqlite';
import {
	knowledgeError,
	type BuildJobInput,
	type BuildJobPatch,
	type BuildJobRecord,
	type ChunkLocator,
	type ChunkRecord,
	type ChunkSearchHit,
	type ChunkSearchOptions,
	type DocumentWriteOptions,
	type DocumentWriteResult,
	type EntityRecord,
	type FailureInput,
	type FailureRecord,
	type KnowledgeDatabaseCapabilities,
	type KnowledgeDocumentInput,
	type KnowledgeDocumentKind,
	type KnowledgeDocumentRecord,
	type KnowledgeGraphInput,
	type KnowledgePointRecord,
	type KnowledgeScope,
	type KnowledgeStats,
	type ObsidianMetadata,
	type RelationEndpointKind,
	type RelationRecord,
	type SourceLocator,
	type UsageInput,
	type UsageRecord,
	type VectorInput,
	type VectorKind,
	type VectorRecord,
} from './types';

export interface KnowledgeGraphWriteResult {
	knowledgePoints: number;
	entities: number;
	relations: number;
	reusedVectors: number;
}

export class KnowledgeDatabase {
	readonly capabilities: KnowledgeDatabaseCapabilities;
	private readonly searchIndex: KnowledgeSearchIndex;
	private closed = false;
	private readonly dispatched = new Set<number>();

	constructor(
		private readonly db: SqliteDatabase,
		readonly vaultRoot: string,
		readonly filePath: string,
		schema: { searchMode: 'fts5' | 'terms'; schemaVersion: number },
	) {
		this.capabilities = { searchMode: schema.searchMode, fts5: schema.searchMode === 'fts5', schemaVersion: schema.schemaVersion };
		this.searchIndex = new KnowledgeSearchIndex(db, schema.searchMode);
	}

	private assertOpen(): void {
		if (this.closed) throw knowledgeError('database-unavailable', '知识库数据库已关闭。');
	}

	private transaction<T>(fn: () => T): T {
		this.assertOpen();
		this.db.exec('BEGIN IMMEDIATE');
		try {
			const result = fn();
			this.db.exec('COMMIT');
			return result;
		} catch (error) {
			try { this.db.exec('ROLLBACK'); } catch { /* 已中止的事务无需再次回滚 */ }
			throw error;
		}
	}

	private count(sql: string, ...params: SqliteParameter[]): number {
		const row = this.db.prepare(sql).get(...params);
		return asNumber(row?.n);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.db.close();
	}

	getStats(): KnowledgeStats {
		this.assertOpen();
		return {
			documents: this.count('SELECT COUNT(*) AS n FROM documents'),
			chunks: this.count('SELECT COUNT(*) AS n FROM chunks'),
			knowledgePoints: this.count('SELECT COUNT(*) AS n FROM knowledge_points'),
			entities: this.count('SELECT COUNT(*) AS n FROM entities'),
			relations: this.count('SELECT COUNT(*) AS n FROM relations'),
			vectors: this.count('SELECT COUNT(*) AS n FROM vectors'),
			searchMode: this.capabilities.searchMode,
			schemaVersion: this.capabilities.schemaVersion,
		};
	}

	getDocument(path: string): KnowledgeDocumentRecord | undefined {
		this.assertOpen();
		const id = requireDocPath(path);
		const row = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
		return row ? mapDocument(row) : undefined;
	}

	listDocuments(options: { kind?: KnowledgeDocumentKind; prefix?: string } = {}): KnowledgeDocumentRecord[] {
		this.assertOpen();
		let sql = 'SELECT * FROM documents';
		const where: string[] = [];
		const params: SqliteParameter[] = [];
		if (options.kind !== undefined) {
			if (!DOCUMENT_KINDS.includes(options.kind)) throw knowledgeError('invalid-argument', '文档类别无效。');
			where.push('kind = ?');
			params.push(options.kind);
		}
		if (options.prefix !== undefined) {
			const prefix = normalizeDirectoryPath(options.prefix);
			if (prefix === undefined) throw knowledgeError('invalid-argument', '目录前缀必须是库内相对路径。');
			const filter = pathPrefixFilter('id', prefix);
			where.push(filter.sql);
			params.push(...filter.params);
		}
		if (where.length) sql += ' WHERE ' + where.join(' AND ');
		sql += ' ORDER BY id ASC';
		return this.db.prepare(sql).all(...params).map(mapDocument);
	}

	shouldSkipDocument(path: string, expected: { versionFingerprint?: string; contentFingerprint?: string }): boolean {
		this.assertOpen();
		const id = requireDocPath(path);
		if (!expected || (typeof expected.versionFingerprint !== 'string' && typeof expected.contentFingerprint !== 'string')) {
			throw knowledgeError('invalid-argument', '跳过判断至少需要版本指纹或内容指纹。');
		}
		const row = this.db.prepare('SELECT version_fingerprint, content_fingerprint, status FROM documents WHERE id = ?').get(id);
		if (!row || asString(row.status) !== 'indexed') return false;
		if (expected.versionFingerprint !== undefined && asString(row.version_fingerprint) !== expected.versionFingerprint) return false;
		if (expected.contentFingerprint !== undefined && asString(row.content_fingerprint) !== expected.contentFingerprint) return false;
		return true;
	}

	private readVectorRows(docId: string, kinds?: readonly VectorKind[]): StoredVectorRow[] {
		let sql = 'SELECT kind, owner_key, model, dimensions, vector, content_hash, created_at, updated_at FROM vectors WHERE doc_id = ?';
		const params: SqliteParameter[] = [docId];
		if (kinds?.length) {
			sql += ` AND kind IN (${kinds.map(() => '?').join(', ')})`;
			params.push(...kinds);
		}
		return this.db.prepare(sql).all(...params).map((row) => ({
			kind: asString(row.kind) as VectorKind,
			ownerKey: asString(row.owner_key),
			model: asString(row.model),
			dimensions: asNumber(row.dimensions),
			vector: row.vector instanceof Uint8Array ? row.vector : new Uint8Array(row.vector as ArrayBuffer),
			contentHash: asString(row.content_hash),
			createdAt: asNumber(row.created_at),
			updatedAt: asNumber(row.updated_at),
		}));
	}

	private insertVectorRow(docId: string, row: StoredVectorRow): void {
		this.db.prepare(
			`INSERT INTO vectors(doc_id, kind, owner_key, model, dimensions, vector, content_hash, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(doc_id, kind, owner_key, model) DO UPDATE SET
				dimensions = excluded.dimensions, vector = excluded.vector,
				content_hash = excluded.content_hash, updated_at = excluded.updated_at`,
		).run(docId, row.kind, row.ownerKey, row.model, row.dimensions, row.vector, row.contentHash, row.createdAt, row.updatedAt);
	}

	private expectedOwnerHash(docId: string, kind: VectorKind, ownerKey: string): string {
		switch (kind) {
			case 'original': {
				const exists = this.db.prepare('SELECT 1 AS ok FROM chunks WHERE doc_id = ? AND content_hash = ? LIMIT 1').get(docId, ownerKey);
				if (!exists) throw knowledgeError('missing-owner', '向量对应的原文分块不存在：' + ownerKey, { path: docId });
				return ownerKey;
			}
			case 'title': {
				const row = this.db.prepare('SELECT title FROM knowledge_points WHERE doc_id = ? AND point_key = ?').get(docId, ownerKey);
				if (!row) throw knowledgeError('missing-owner', '标题向量对应的知识点不存在：' + ownerKey, { path: docId });
				return titleContentHash(asString(row.title));
			}
			case 'knowledge': {
				const row = this.db.prepare('SELECT title, summary, category, keywords, content FROM knowledge_points WHERE doc_id = ? AND point_key = ?').get(docId, ownerKey);
				if (!row) throw knowledgeError('missing-owner', '向量对应的知识点不存在：' + ownerKey, { path: docId });
				return knowledgePointContentHash({
					title: asString(row.title),
					summary: asNullableString(row.summary) ?? undefined,
					category: asNullableString(row.category) ?? undefined,
					keywords: parseJson<string[]>(row.keywords, []),
					content: asNullableString(row.content) ?? undefined,
				});
			}
			case 'entity': {
				const row = this.db.prepare('SELECT name, type, description, aliases FROM entities WHERE doc_id = ? AND entity_key = ?').get(docId, ownerKey);
				if (!row) throw knowledgeError('missing-owner', '向量对应的实体不存在：' + ownerKey, { path: docId });
				return entityContentHash({
					name: asString(row.name),
					type: asString(row.type),
					description: asNullableString(row.description) ?? undefined,
					aliases: parseJson<string[]>(row.aliases, []),
				});
			}
			case 'relation': {
				const row = this.db.prepare(
					'SELECT source_kind, source_key, target_kind, target_key, type, description FROM relations WHERE doc_id = ? AND relation_key = ?',
				).get(docId, ownerKey);
				if (!row) throw knowledgeError('missing-owner', '向量对应的关系不存在：' + ownerKey, { path: docId });
				return relationContentHash({
					sourceKind: asString(row.source_kind) as RelationEndpointKind,
					sourceKey: asString(row.source_key),
					targetKind: asString(row.target_kind) as RelationEndpointKind,
					targetKey: asString(row.target_key),
					type: asString(row.type),
					description: asNullableString(row.description) ?? undefined,
				});
			}
		}
	}

	private validateVector(docId: string, input: VectorInput, position: number): StoredVectorRow {
		if (!input || typeof input !== 'object') throw knowledgeError('invalid-argument', `第 ${position + 1} 个向量格式无效。`);
		if (!VECTOR_KINDS.includes(input.kind)) throw knowledgeError('invalid-argument', '向量类别无效：' + String(input.kind));
		const ownerKey = requireNonEmptyString(input.ownerKey, '向量所有者键');
		const model = requireNonEmptyString(input.model, '向量模型');
		let encoded: { blob: Uint8Array; dimensions: number };
		try {
			encoded = encodeVector(input.vector);
		} catch (error) {
			throw knowledgeError('invalid-vector', error instanceof Error ? error.message : String(error), {
				path: docId,
				details: { kind: input.kind, ownerKey, model },
			});
		}
		const contentHash = this.expectedOwnerHash(docId, input.kind, ownerKey);
		const now = Date.now();
		return { kind: input.kind, ownerKey, model, dimensions: encoded.dimensions, vector: encoded.blob, contentHash, createdAt: now, updatedAt: now };
	}

	private insertGraph(docId: string, graph: NormalizedGraph, now: number): Map<string, string> {
		const expected = new Map<string, string>();
		const insertPoint = this.db.prepare(
			`INSERT INTO knowledge_points(doc_id, point_key, title, summary, category, keywords, content, locator, chunk_indexes, metadata, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		for (const point of graph.knowledgePoints) {
			insertPoint.run(
				docId, point.key, point.title, point.summary ?? null, point.category ?? null,
				JSON.stringify(point.keywords ?? []), point.content ?? null,
				point.locator ? jsonStringify(point.locator, '知识点定位') : null,
				JSON.stringify(point.chunkIndexes ?? []), jsonStringify(point.metadata ?? {}, '知识点元数据'), now, now,
			);
			expected.set('knowledge\0' + point.key, knowledgePointContentHash(point));
			expected.set('title\0' + point.key, titleContentHash(point.title));
		}
		const insertEntity = this.db.prepare(
			`INSERT INTO entities(doc_id, entity_key, name, type, description, aliases, locator, metadata)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		for (const entity of graph.entities) {
			insertEntity.run(
				docId, entity.key, entity.name, entity.type, entity.description ?? null,
				JSON.stringify(entity.aliases ?? []), entity.locator ? jsonStringify(entity.locator, '实体定位') : null,
				jsonStringify(entity.metadata ?? {}, '实体元数据'),
			);
			expected.set('entity\0' + entity.key, entityContentHash(entity));
		}
		const insertRelation = this.db.prepare(
			`INSERT INTO relations(doc_id, relation_key, source_kind, source_key, target_kind, target_key, type, description, weight, locator, metadata)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		for (const relation of graph.relations) {
			insertRelation.run(
				docId, relation.key, relation.sourceKind, relation.sourceKey, relation.targetKind, relation.targetKey,
				relation.type, relation.description ?? null, relation.weight ?? null,
				relation.locator ? jsonStringify(relation.locator, '关系定位') : null,
				jsonStringify(relation.metadata ?? {}, '关系元数据'),
			);
			expected.set('relation\0' + relation.key, relationContentHash(relation));
		}
		return expected;
	}

	private insertMetadata(docId: string, metadata: ObsidianMetadata, now: number): void {
		this.db.prepare(
			`INSERT INTO obsidian_metadata(doc_id, aliases, tags, properties, links, wikilinks, headings, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(doc_id) DO UPDATE SET
				aliases = excluded.aliases, tags = excluded.tags, properties = excluded.properties,
				links = excluded.links, wikilinks = excluded.wikilinks, headings = excluded.headings, updated_at = excluded.updated_at`,
		).run(
			docId, JSON.stringify(metadata.aliases), JSON.stringify(metadata.tags),
			jsonStringify(metadata.properties, 'properties'), jsonStringify(metadata.links, 'links'),
			jsonStringify(metadata.wikilinks, 'wikilinks'), jsonStringify(metadata.headings, 'headings'), now,
		);
	}

	private reattachVectors(
		docId: string,
		oldRows: readonly StoredVectorRow[],
		expected: Map<string, string>,
		existingKeys: Set<string>,
		now: number,
	): number {
		let reused = 0;
		for (const old of oldRows) {
			const key = `${old.kind}\0${old.ownerKey}\0${old.model}`;
			if (existingKeys.has(key)) continue;
			if (expected.get(`${old.kind}\0${old.ownerKey}`) !== old.contentHash) continue;
			this.insertVectorRow(docId, { ...old, updatedAt: now });
			existingKeys.add(key);
			reused++;
		}
		return reused;
	}

	private deleteDocumentInternal(docId: string): boolean {
		const exists = this.db.prepare('SELECT 1 AS ok FROM documents WHERE id = ?').get(docId);
		if (!exists) return false;
		this.searchIndex.removeDocument(docId);
		this.db.prepare('DELETE FROM documents WHERE id = ?').run(docId);
		return true;
	}

	replaceDocument(input: KnowledgeDocumentInput, options: DocumentWriteOptions = {}): DocumentWriteResult {
		this.assertOpen();
		if (!input || typeof input !== 'object') throw knowledgeError('invalid-argument', '文档写入内容不能为空。');
		const descriptor = validateDescriptor(input.document);
		const chunks = validateChunks(input.chunks);
		const metadata = normalizeMetadata(input.metadata);
		const graph = validateGraph({ knowledgePoints: input.knowledgePoints ?? [], entities: input.entities ?? [], relations: input.relations ?? [] });
		const vectors = input.vectors ?? [];
		if (!isArrayValue(vectors)) throw knowledgeError('invalid-argument', '向量列表必须是数组。');
		const preserveVectors = options.preserveVectors !== false;
		return this.transaction(() => {
			const existing = this.db.prepare('SELECT created_at, version_fingerprint, status, chunk_count FROM documents WHERE id = ?').get(descriptor.path);
			if (options.skipIfUnchanged && existing && asString(existing.version_fingerprint) === descriptor.versionFingerprint && asString(existing.status) === 'indexed') {
				return {
					status: 'skipped' as const,
					path: descriptor.path,
					chunkCount: asNumber(existing.chunk_count),
					vectorCount: this.count('SELECT COUNT(*) AS n FROM vectors WHERE doc_id = ?', descriptor.path),
					reusedVectors: 0,
				};
			}
			const oldVectors = preserveVectors ? this.readVectorRows(descriptor.path) : [];
			const createdAt = existing ? asNumber(existing.created_at) : Date.now();
			const now = Date.now();
			if (existing) this.deleteDocumentInternal(descriptor.path);
			this.db.prepare(
				`INSERT INTO documents(id, kind, title, content_fingerprint, version_fingerprint, source_size, source_dev, source_ino, mtime_ms, source_ctime_ms, char_count, block_count, chunk_count, status, created_at, updated_at, indexed_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				descriptor.path, descriptor.kind, descriptor.title, descriptor.contentFingerprint, descriptor.versionFingerprint,
				descriptor.sourceSize ?? 0, descriptor.sourceDev ?? null, descriptor.sourceIno ?? null, descriptor.mtimeMs ?? null,
				descriptor.sourceCtimeMs ?? null,
				descriptor.charCount, descriptor.blockCount, chunks.length,
				descriptor.status ?? 'indexed', createdAt, now, descriptor.indexedAt ?? now,
			);
			const insertChunk = this.db.prepare(
				`INSERT INTO chunks(doc_id, chunk_index, text, content_hash, locator, heading_path, block_indexes, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			const expected = new Map<string, string>();
			for (const chunk of chunks) {
				const result = insertChunk.run(descriptor.path, chunk.index, chunk.text, chunk.contentHash, chunk.locator, chunk.headingPath, chunk.blockIndexes, now);
				const chunkId = asNumber(result.lastInsertRowid);
				this.searchIndex.indexChunk(chunkId, chunk.text, parseJson<string[]>(chunk.headingPath, []), descriptor.title);
				expected.set('original\0' + chunk.contentHash, chunk.contentHash);
			}
			this.insertMetadata(descriptor.path, metadata, now);
			const graphExpected = this.insertGraph(descriptor.path, graph, now);
			for (const [key, value] of graphExpected) expected.set(key, value);
			const existingKeys = new Set<string>();
			for (let i = 0; i < vectors.length; i++) {
				const row = this.validateVector(descriptor.path, vectors[i]!, i);
				this.insertVectorRow(descriptor.path, row);
				existingKeys.add(`${row.kind}\0${row.ownerKey}\0${row.model}`);
			}
			const reused = this.reattachVectors(descriptor.path, oldVectors, expected, existingKeys, now);
			return {
				status: 'replaced' as const,
				path: descriptor.path,
				chunkCount: chunks.length,
				vectorCount: this.count('SELECT COUNT(*) AS n FROM vectors WHERE doc_id = ?', descriptor.path),
				reusedVectors: reused,
			};
		});
	}

	removeDocument(path: string): boolean {
		this.assertOpen();
		const id = requireDocPath(path);
		return this.transaction(() => this.deleteDocumentInternal(id));
	}

	removeDocuments(paths: readonly string[]): number {
		this.assertOpen();
		if (!isArrayValue(paths)) throw knowledgeError('invalid-argument', '路径列表必须是数组。');
		const ids = [...new Set(paths.map(requireDocPath))];
		return this.transaction(() => ids.reduce((count, id) => count + (this.deleteDocumentInternal(id) ? 1 : 0), 0));
	}

	removeDocumentsUnderDirectory(directory: string): number {
		this.assertOpen();
		const normalized = normalizeDirectoryPath(directory);
		if (normalized === undefined) throw knowledgeError('invalid-argument', '要移除的目录必须是库内相对路径。');
		return this.transaction(() => {
			const filter = pathPrefixFilter('id', normalized, false);
			const rows = this.db.prepare(`SELECT id FROM documents WHERE ${filter.sql}`).all(...filter.params);
			let removed = 0;
			for (const row of rows) {
				if (this.deleteDocumentInternal(asString(row.id))) removed++;
			}
			return removed;
		});
	}

	removeDocumentsInScope(scope: KnowledgeScope): number {
		this.assertOpen();
		if (!scope || typeof scope !== 'object') throw knowledgeError('invalid-argument', '移除范围无效。');
		if (scope.kind === 'vault') return this.clear();
		if (scope.kind === 'directory') return this.removeDocumentsUnderDirectory(scope.path);
		throw knowledgeError('invalid-argument', '移除范围必须是整库或指定目录。');
	}

	clear(options: { includeHistory?: boolean } = {}): number {
		this.assertOpen();
		return this.transaction(() => {
			const count = this.count('SELECT COUNT(*) AS n FROM documents');
			this.searchIndex.clear();
			this.db.exec('DELETE FROM documents');
			if (options.includeHistory) {
				this.db.exec('DELETE FROM usage_records');
				this.db.exec('DELETE FROM build_failures');
				this.db.exec('DELETE FROM build_jobs');
			}
			return count;
		});
	}

	private mapChunkRow(row: Record<string, unknown>): ChunkRecord {
		const documentPath = asString(row.doc_id);
		const locator = parseJson<ChunkLocator>(row.locator, { path: documentPath });
		return {
			id: asNumber(row.id),
			documentPath,
			index: asNumber(row.chunk_index),
			text: asString(row.text),
			contentHash: asString(row.content_hash),
			locator: locator && typeof locator === 'object' ? locator : { path: documentPath },
			headingPath: parseJson<string[]>(row.heading_path, []),
			blockIndexes: parseJson<number[]>(row.block_indexes, []),
		};
	}

	getChunks(docPath: string): ChunkRecord[] {
		this.assertOpen();
		const id = requireDocPath(docPath);
		return this.db.prepare('SELECT * FROM chunks WHERE doc_id = ? ORDER BY chunk_index ASC').all(id).map((row) => this.mapChunkRow(row));
	}

	getChunk(chunkId: number): ChunkRecord | undefined {
		this.assertOpen();
		if (!Number.isInteger(chunkId) || chunkId < 1) throw knowledgeError('invalid-argument', '分块编号必须是正整数。');
		const row = this.db.prepare('SELECT * FROM chunks WHERE id = ?').get(chunkId);
		return row ? this.mapChunkRow(row) : undefined;
	}

	getObsidianMetadata(docPath: string): ObsidianMetadata | undefined {
		this.assertOpen();
		const id = requireDocPath(docPath);
		const exists = this.db.prepare('SELECT 1 AS ok FROM documents WHERE id = ?').get(id);
		if (!exists) return undefined;
		const row = this.db.prepare('SELECT * FROM obsidian_metadata WHERE doc_id = ?').get(id);
		if (!row) return emptyMetadata();
		return {
			aliases: parseJson<string[]>(row.aliases, []),
			tags: parseJson<string[]>(row.tags, []),
			properties: parseJson<Record<string, unknown>>(row.properties, {}),
			links: parseJson<ObsidianMetadata['links']>(row.links, []),
			wikilinks: parseJson<ObsidianMetadata['wikilinks']>(row.wikilinks, []),
			headings: parseJson<ObsidianMetadata['headings']>(row.headings, []),
		};
	}

	replaceObsidianMetadata(docPath: string, metadata: ObsidianMetadata): ObsidianMetadata {
		this.assertOpen();
		const id = requireDocPath(docPath);
		const normalized = normalizeMetadata(metadata);
		return this.transaction(() => {
			if (!this.db.prepare('SELECT 1 AS ok FROM documents WHERE id = ?').get(id)) {
				throw knowledgeError('missing-owner', '文档不存在：' + id, { path: id });
			}
			this.insertMetadata(id, normalized, Date.now());
			return normalized;
		});
	}

	getKnowledgeGraph(docPath: string): { knowledgePoints: KnowledgePointRecord[]; entities: EntityRecord[]; relations: RelationRecord[] } {
		this.assertOpen();
		const id = requireDocPath(docPath);
		return {
			knowledgePoints: this.db.prepare('SELECT * FROM knowledge_points WHERE doc_id = ? ORDER BY id ASC').all(id).map((row) => this.mapKnowledgePoint(row)),
			entities: this.db.prepare('SELECT * FROM entities WHERE doc_id = ? ORDER BY id ASC').all(id).map((row) => this.mapEntity(row)),
			relations: this.db.prepare('SELECT * FROM relations WHERE doc_id = ? ORDER BY id ASC').all(id).map((row) => this.mapRelation(row)),
		};
	}

	private mapKnowledgePoint(row: Record<string, unknown>): KnowledgePointRecord {
		return {
			id: asNumber(row.id),
			documentPath: asString(row.doc_id),
			key: asString(row.point_key),
			title: asString(row.title),
			summary: asNullableString(row.summary),
			category: asNullableString(row.category),
			keywords: parseJson<string[]>(row.keywords, []),
			content: asNullableString(row.content),
			locator: parseJson<SourceLocator | null>(row.locator, null),
			chunkIndexes: parseJson<number[]>(row.chunk_indexes, []),
			metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
			createdAt: asNumber(row.created_at),
			updatedAt: asNumber(row.updated_at),
		};
	}

	private mapEntity(row: Record<string, unknown>): EntityRecord {
		return {
			id: asNumber(row.id),
			documentPath: asString(row.doc_id),
			key: asString(row.entity_key),
			name: asString(row.name),
			type: asString(row.type),
			description: asNullableString(row.description),
			aliases: parseJson<string[]>(row.aliases, []),
			locator: parseJson<SourceLocator | null>(row.locator, null),
			metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
		};
	}

	private mapRelation(row: Record<string, unknown>): RelationRecord {
		return {
			id: asNumber(row.id),
			documentPath: asString(row.doc_id),
			key: asString(row.relation_key),
			sourceKind: asString(row.source_kind) as RelationEndpointKind,
			sourceKey: asString(row.source_key),
			targetKind: asString(row.target_kind) as RelationEndpointKind,
			targetKey: asString(row.target_key),
			type: asString(row.type),
			description: asNullableString(row.description),
			weight: asNullableNumber(row.weight),
			locator: parseJson<SourceLocator | null>(row.locator, null),
			metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
		};
	}

	/** 按文档集合读取指定行；空集合直接返回，避免生成非法 IN ()。 */
	private selectByDocPaths<T>(table: string, docPaths: readonly string[] | undefined, mapper: (row: Record<string, unknown>) => T, extra?: { sql: string; params: SqliteParameter[] }): T[] {
		if (docPaths !== undefined && !docPaths.length) return [];
		const result: T[] = [];
		const chunkSize = 400;
		const order = table === 'obsidian_metadata' ? 'doc_id' : 'id';
		if (docPaths === undefined) {
			const where = extra ? ' WHERE ' + extra.sql : '';
			const sql = `SELECT * FROM ${table}${where} ORDER BY ${order} ASC`;
			return this.db.prepare(sql).all(...(extra?.params ?? [])).map(mapper);
		}
		const ids = [...new Set(docPaths)];
		for (let offset = 0; offset < ids.length; offset += chunkSize) {
			const slice = ids.slice(offset, offset + chunkSize);
			const conditions = [`doc_id IN (${slice.map(() => '?').join(', ')})`];
			if (extra) conditions.push(extra.sql);
			const sql = `SELECT * FROM ${table} WHERE ${conditions.join(' AND ')} ORDER BY ${order} ASC`;
			for (const row of this.db.prepare(sql).all(...slice, ...(extra?.params ?? []))) result.push(mapper(row));
		}
		return result;
	}

	listKnowledgePoints(filter: { docPaths?: readonly string[] } = {}): KnowledgePointRecord[] {
		this.assertOpen();
		return this.selectByDocPaths('knowledge_points', filter.docPaths, (row) => this.mapKnowledgePoint(row));
	}

	listEntities(filter: { docPaths?: readonly string[] } = {}): EntityRecord[] {
		this.assertOpen();
		return this.selectByDocPaths('entities', filter.docPaths, (row) => this.mapEntity(row));
	}

	listRelations(filter: { docPaths?: readonly string[] } = {}): RelationRecord[] {
		this.assertOpen();
		return this.selectByDocPaths('relations', filter.docPaths, (row) => this.mapRelation(row));
	}

	listObsidianMetadata(filter: { docPaths?: readonly string[] } = {}): Array<{ documentPath: string; metadata: ObsidianMetadata }> {
		this.assertOpen();
		const map = (row: Record<string, unknown>) => ({
			documentPath: asString(row.doc_id),
			metadata: {
				aliases: parseJson<string[]>(row.aliases, []),
				tags: parseJson<string[]>(row.tags, []),
				properties: parseJson<Record<string, unknown>>(row.properties, {}),
				links: parseJson<ObsidianMetadata['links']>(row.links, []),
				wikilinks: parseJson<ObsidianMetadata['wikilinks']>(row.wikilinks, []),
				headings: parseJson<ObsidianMetadata['headings']>(row.headings, []),
			} satisfies ObsidianMetadata,
		});
		return this.selectByDocPaths('obsidian_metadata', filter.docPaths, map)
			.map(({ documentPath, metadata }) => ({ documentPath, metadata }));
	}

	private mapVectorRow(docId: string, row: Record<string, unknown>): VectorRecord {
		return {
			documentPath: docId,
			kind: asString(row.kind) as VectorKind,
			ownerKey: asString(row.owner_key),
			model: asString(row.model),
			dimensions: asNumber(row.dimensions),
			vector: decodeVector(row.vector instanceof Uint8Array ? row.vector : new Uint8Array(row.vector as ArrayBuffer)),
			contentHash: asString(row.content_hash),
			updatedAt: asNumber(row.updated_at),
		};
	}

	/** 读取某个向量模型下的所有向量（可按知识图谱类别过滤），供图检索与状态统计。 */
	getVectorsForModel(filter: { model: string; kinds?: readonly VectorKind[]; docPaths?: readonly string[] }): VectorRecord[] {
		this.assertOpen();
		const model = requireNonEmptyString(filter.model, '向量模型');
		const kinds = filter.kinds?.length ? [...filter.kinds] : undefined;
		if (kinds) {
			for (const kind of kinds) {
				if (!VECTOR_KINDS.includes(kind)) throw knowledgeError('invalid-argument', '向量类别无效：' + String(kind));
			}
		}
		const docPaths = filter.docPaths ? [...new Set(filter.docPaths)] : undefined;
		if (docPaths !== undefined && !docPaths.length) return [];
		const result: VectorRecord[] = [];
		const chunkSize = 400;
		const chunks: (string[] | undefined)[] = docPaths === undefined ? [undefined] : [];
		if (docPaths !== undefined) {
			for (let offset = 0; offset < docPaths.length; offset += chunkSize) chunks.push(docPaths.slice(offset, offset + chunkSize));
		}
		for (const slice of chunks) {
			const conditions = ['model = ?'];
			const params: SqliteParameter[] = [model];
			if (kinds) {
				conditions.push(`kind IN (${kinds.map(() => '?').join(', ')})`);
				params.push(...kinds);
			}
			if (slice) {
				conditions.push(`doc_id IN (${slice.map(() => '?').join(', ')})`);
				params.push(...slice);
			}
			const rows = this.db.prepare(`SELECT * FROM vectors WHERE ${conditions.join(' AND ')} ORDER BY doc_id ASC, id ASC`).all(...params);
			for (const row of rows) result.push(this.mapVectorRow(asString(row.doc_id), row));
		}
		return result;
	}

	deleteVectorsExceptModel(keepModel: string): number {
		this.assertOpen();
		const model = requireNonEmptyString(keepModel, '向量模型');
		return Number(this.db.prepare('DELETE FROM vectors WHERE model <> ?').run(model).changes);
	}

	/** 仅同步源文件身份（大小、设备号、inode、时间戳），不改正文索引与版本。 */
	updateDocumentSourceIdentity(path: string, identity: {
		sourceSize: number; sourceDev: number | null; sourceIno: number | null; mtimeMs: number | null; sourceCtimeMs: number | null;
	}): boolean {
		this.assertOpen();
		const id = requireDocPath(path);
		return Number(this.db.prepare(
			'UPDATE documents SET source_size = ?, source_dev = ?, source_ino = ?, mtime_ms = ?, source_ctime_ms = ?, updated_at = ? WHERE id = ?',
		).run(identity.sourceSize, identity.sourceDev, identity.sourceIno, identity.mtimeMs, identity.sourceCtimeMs, Date.now(), id).changes) > 0;
	}

	setDocumentStatus(path: string, status: 'indexed' | 'partial' | 'failed'): boolean {
		this.assertOpen();
		const id = requireDocPath(path);
		if (!['indexed', 'partial', 'failed'].includes(status)) throw knowledgeError('invalid-argument', '文档状态无效：' + String(status));
		return Number(this.db.prepare('UPDATE documents SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id).changes) > 0;
	}

	listDocumentSummaries(options: { kind?: KnowledgeDocumentKind; prefix?: string; status?: 'indexed' | 'partial' | 'failed' } = {}): Array<KnowledgeDocumentRecord & { knowledgePoints: number; entities: number; relations: number; vectors: number }> {
		this.assertOpen();
		const where: string[] = [];
		const params: SqliteParameter[] = [];
		if (options.kind !== undefined) {
			if (!DOCUMENT_KINDS.includes(options.kind)) throw knowledgeError('invalid-argument', '文档类别无效。');
			where.push('d.kind = ?');
			params.push(options.kind);
		}
		if (options.prefix !== undefined) {
			const prefix = normalizeDirectoryPath(options.prefix);
			if (prefix === undefined) throw knowledgeError('invalid-argument', '目录前缀必须是库内相对路径。');
			const filter = pathPrefixFilter('d.id', prefix);
			where.push(filter.sql);
			params.push(...filter.params);
		}
		if (options.status !== undefined) {
			where.push('d.status = ?');
			params.push(options.status);
		}
		const sql = `SELECT d.*,
			(SELECT COUNT(*) FROM knowledge_points k WHERE k.doc_id = d.id) AS kp_count,
			(SELECT COUNT(*) FROM entities e WHERE e.doc_id = d.id) AS entity_count,
			(SELECT COUNT(*) FROM relations r WHERE r.doc_id = d.id) AS relation_count,
			(SELECT COUNT(*) FROM vectors v WHERE v.doc_id = d.id) AS vector_count
			FROM documents d${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY d.id ASC`;
		return this.db.prepare(sql).all(...params).map((row) => ({
			...mapDocument(row),
			knowledgePoints: asNumber(row.kp_count),
			entities: asNumber(row.entity_count),
			relations: asNumber(row.relation_count),
			vectors: asNumber(row.vector_count),
		}));
	}

	/** 其他连接提交数据后发生变化，用于刷新仍在运行的实例。 */
	dataVersion(): number {
		this.assertOpen();
		return asNumber(this.db.prepare('PRAGMA data_version').get()?.data_version);
	}

	usageByStage(filter: { since?: number; until?: number } = {}): Array<{ stage: string; calls: number; inputTokens: number; outputTokens: number; estimatedCalls: number }> {
		this.assertOpen();
		const where: string[] = [];
		const params: SqliteParameter[] = [];
		if (filter.since !== undefined) { where.push('created_at >= ?'); params.push(filter.since); }
		if (filter.until !== undefined) { where.push('created_at < ?'); params.push(filter.until); }
		// 本实例仍在等待的请求已经列入预留。重启后无法获得其回执，保留磁盘上的估算。
		if (this.dispatched.size) {
			where.push('id NOT IN (' + [...this.dispatched].map(() => '?').join(',') + ')');
			params.push(...this.dispatched);
		}
		const sql = `SELECT stage, SUM(calls) AS calls, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
			SUM(CASE WHEN json_valid(metadata) AND json_extract(metadata, '$.estimated') = 1 THEN calls ELSE 0 END) AS estimated_calls
			FROM usage_records${where.length ? ' WHERE ' + where.join(' AND ') : ''} GROUP BY stage ORDER BY stage ASC`;
		return this.db.prepare(sql).all(...params).map((row) => ({
			stage: asString(row.stage),
			estimatedCalls: asNumber(row.estimated_calls),
			calls: asNumber(row.calls),
			inputTokens: asNumber(row.input_tokens),
			outputTokens: asNumber(row.output_tokens),
		}));
	}

	sumUsage(filter: { since?: number; until?: number } = {}): { calls: number; inputTokens: number; outputTokens: number } {
		return this.usageByStage(filter).reduce((total, row) => ({
			calls: total.calls + row.calls,
			inputTokens: total.inputTokens + row.inputTokens,
			outputTokens: total.outputTokens + row.outputTokens,
		}), { calls: 0, inputTokens: 0, outputTokens: 0 });
	}

	replaceKnowledgeGraph(docPath: string, graph: KnowledgeGraphInput): KnowledgeGraphWriteResult {
		this.assertOpen();
		const id = requireDocPath(docPath);
		const normalized = validateGraph(graph);
		return this.transaction(() => {
			if (!this.db.prepare('SELECT 1 AS ok FROM documents WHERE id = ?').get(id)) {
				throw knowledgeError('missing-owner', '文档不存在：' + id, { path: id });
			}
			const oldVectors = this.readVectorRows(id, ['title', 'knowledge', 'entity', 'relation']);
			this.db.prepare('DELETE FROM knowledge_points WHERE doc_id = ?').run(id);
			this.db.prepare('DELETE FROM entities WHERE doc_id = ?').run(id);
			this.db.prepare('DELETE FROM relations WHERE doc_id = ?').run(id);
			this.db.prepare("DELETE FROM vectors WHERE doc_id = ? AND kind IN ('title','knowledge','entity','relation')").run(id);
			const now = Date.now();
			const expected = this.insertGraph(id, normalized, now);
			const reused = this.reattachVectors(id, oldVectors, expected, new Set(), now);
			return {
				knowledgePoints: normalized.knowledgePoints.length,
				entities: normalized.entities.length,
				relations: normalized.relations.length,
				reusedVectors: reused,
			};
		});
	}

	saveVectors(docPath: string, vectors: readonly VectorInput[]): number {
		this.assertOpen();
		const id = requireDocPath(docPath);
		if (!isArrayValue(vectors)) throw knowledgeError('invalid-argument', '向量列表必须是数组。');
		return this.transaction(() => {
			if (!this.db.prepare('SELECT 1 AS ok FROM documents WHERE id = ?').get(id)) {
				throw knowledgeError('missing-owner', '文档不存在：' + id, { path: id });
			}
			for (let i = 0; i < vectors.length; i++) {
				this.insertVectorRow(id, this.validateVector(id, vectors[i]!, i));
			}
			return vectors.length;
		});
	}

	deleteVectors(docPath: string, filter: { kind?: VectorKind; model?: string } = {}): number {
		this.assertOpen();
		const id = requireDocPath(docPath);
		let sql = 'DELETE FROM vectors WHERE doc_id = ?';
		const params: SqliteParameter[] = [id];
		if (filter.kind !== undefined) {
			if (!VECTOR_KINDS.includes(filter.kind)) throw knowledgeError('invalid-argument', '向量类别无效。');
			sql += ' AND kind = ?';
			params.push(filter.kind);
		}
		if (filter.model !== undefined) {
			sql += ' AND model = ?';
			params.push(requireNonEmptyString(filter.model, '向量模型'));
		}
		return Number(this.db.prepare(sql).run(...params).changes);
	}

	getVectors(docPath: string, filter: { kind?: VectorKind; model?: string } = {}): VectorRecord[] {
		this.assertOpen();
		const id = requireDocPath(docPath);
		let sql = 'SELECT kind, owner_key, model, dimensions, vector, content_hash, updated_at FROM vectors WHERE doc_id = ?';
		const params: SqliteParameter[] = [id];
		if (filter.kind !== undefined) {
			if (!VECTOR_KINDS.includes(filter.kind)) throw knowledgeError('invalid-argument', '向量类别无效。');
			sql += ' AND kind = ?';
			params.push(filter.kind);
		}
		if (filter.model !== undefined) {
			sql += ' AND model = ?';
			params.push(requireNonEmptyString(filter.model, '向量模型'));
		}
		sql += ' ORDER BY kind ASC, owner_key ASC, model ASC';
		return this.db.prepare(sql).all(...params).map((row) => this.mapVectorRow(id, row));
	}

	searchChunks(query: string, options?: ChunkSearchOptions): ChunkSearchHit[] {
		this.assertOpen();
		return this.searchIndex.search(query, options);
	}
	createBuild(input: BuildJobInput = {}): BuildJobRecord {
		this.assertOpen();
		return createBuildJob(this.db, input);
	}

	updateBuild(id: string, patch: BuildJobPatch): BuildJobRecord {
		this.assertOpen();
		return updateBuildJob(this.db, id, patch);
	}

	finishBuild(id: string, patch: Omit<BuildJobPatch, 'finishedAt'> = {}): BuildJobRecord {
		this.assertOpen();
		return finishBuildJob(this.db, id, patch);
	}

	getBuild(id: string): BuildJobRecord | undefined {
		this.assertOpen();
		return getBuildJob(this.db, id);
	}

	listBuilds(limit = 20): BuildJobRecord[] {
		this.assertOpen();
		return listBuildJobs(this.db, limit);
	}

	recordFailure(input: FailureInput): FailureRecord {
		this.assertOpen();
		return recordFailureRecord(this.db, input);
	}

	listFailures(filter: { jobId?: string; path?: string; limit?: number } = {}): FailureRecord[] {
		this.assertOpen();
		return listFailureRecords(this.db, filter);
	}

	clearFailures(jobId?: string): number {
		this.assertOpen();
		return clearFailureRecords(this.db, jobId);
	}

	checkpointUsage(input: UsageInput): number {
		const { id } = this.recordUsage(input);
		this.dispatched.add(id);
		return id;
	}

	recordUsage(input: UsageInput, dispatchedId?: number): UsageRecord {
		this.assertOpen();
		if (dispatchedId !== undefined && !this.dispatched.has(dispatchedId)) {
			throw knowledgeError('invalid-argument', '该次请求已结算。');
		}
		const result = recordUsageRecord(this.db, input, dispatchedId);
		if (dispatchedId !== undefined) this.dispatched.delete(dispatchedId);
		return result;
	}

	listUsage(filter: { jobId?: string; docId?: string; limit?: number } = {}): UsageRecord[] {
		this.assertOpen();
		return listUsageRecords(this.db, filter);
	}

}

import { normalizeVaultRelativePath } from './formats';
import {
	knowledgeError,
	type BuildJobRecord,
	type BuildStatus,
	type DocumentDescriptor,
	type EntityInput,
	type FailureRecord,
	type KnowledgeChunkInput,
	type KnowledgeDocumentKind,
	type KnowledgeDocumentRecord,
	type KnowledgeGraphInput,
	type KnowledgePointInput,
	type ObsidianMetadata,
	type RelationEndpointKind,
	type RelationInput,
	type UsageRecord,
	type VectorKind,
} from './types';

/** 数据库输入校验、行映射与序列化辅助。 */

export const DOCUMENT_KINDS: readonly KnowledgeDocumentKind[] = ['markdown', 'text', 'pdf', 'docx', 'xlsx'];
export const VECTOR_KINDS: readonly VectorKind[] = ['original', 'title', 'knowledge', 'entity', 'relation'];
export const BUILD_STATUSES: readonly BuildStatus[] = ['running', 'completed', 'failed', 'cancelled', 'paused'];
export const ENDPOINT_KINDS: readonly RelationEndpointKind[] = ['entity', 'knowledge'];

export function asString(value: unknown): string {
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
	return '';
}

export function isArrayValue(value: unknown): boolean {
	return Array.isArray(value);
}

export function asNumber(value: unknown): number {
	if (typeof value === 'number') return value;
	if (typeof value === 'bigint') return Number(value);
	const parsed = Number(value ?? 0);
	return Number.isFinite(parsed) ? parsed : 0;
}

export function asNullableString(value: unknown): string | null {
	return value === null || value === undefined ? null : asString(value);
}

export function asNullableNumber(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

export function parseJson<T>(value: unknown, fallback: T): T {
	if (typeof value !== 'string') return fallback;
	try {
		return JSON.parse(value) as T;
	} catch {
		return fallback;
	}
}

export function jsonStringify(value: unknown, label: string): string {
	try {
		const text = JSON.stringify(value);
		if (text === undefined) throw new Error('undefined');
		return text;
	} catch {
		throw knowledgeError('invalid-argument', label + ' 无法序列化为 JSON。');
	}
}

export function requireDocPath(value: string): string {
	const normalized = normalizeVaultRelativePath(value);
	if (normalized === undefined) throw knowledgeError('invalid-argument', '无效的文档路径：' + String(value));
	return normalized;
}

export function requireNonEmptyString(value: unknown, label: string): string {
	if (typeof value !== 'string' || !value.trim()) throw knowledgeError('invalid-argument', label + ' 不能为空。');
	return value;
}

export function nonNegativeInteger(value: unknown, label: string): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw knowledgeError('invalid-argument', label + ' 必须是非负整数。');
	return value;
}

export function optionalPositiveInteger(value: unknown, label: string, fallback: number, max: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
		throw knowledgeError('invalid-argument', `${label} 必须在 1 到 ${max} 之间。`);
	}
	return value;
}

export function emptyMetadata(): ObsidianMetadata {
	return { aliases: [], tags: [], properties: {}, links: [], wikilinks: [], headings: [] };
}

export function normalizeMetadata(metadata?: ObsidianMetadata): ObsidianMetadata {
	if (!metadata) return emptyMetadata();
	if (typeof metadata !== 'object') throw knowledgeError('invalid-argument', 'Obsidian 元数据格式无效。');
	const stringArray = (value: unknown, label: string): string[] => {
		if (!isArrayValue(value) || (value as unknown[]).some((item) => typeof item !== 'string')) throw knowledgeError('invalid-argument', label + ' 必须是字符串数组。');
		return [...(value as string[])];
	};
	const properties = metadata.properties && typeof metadata.properties === 'object' && !isArrayValue(metadata.properties)
		? metadata.properties
		: {};
	return {
		aliases: stringArray(metadata.aliases ?? [], 'aliases'),
		tags: stringArray(metadata.tags ?? [], 'tags'),
		properties: JSON.parse(jsonStringify(properties, 'properties')) as Record<string, unknown>,
		links: JSON.parse(jsonStringify(metadata.links ?? [], 'links')) as ObsidianMetadata['links'],
		wikilinks: JSON.parse(jsonStringify(metadata.wikilinks ?? [], 'wikilinks')) as ObsidianMetadata['wikilinks'],
		headings: JSON.parse(jsonStringify(metadata.headings ?? [], 'headings')) as ObsidianMetadata['headings'],
	};
}

export function mapDocument(row: Record<string, unknown>): KnowledgeDocumentRecord {
	return {
		path: asString(row.id),
		kind: asString(row.kind) as KnowledgeDocumentKind,
		title: asString(row.title),
		contentFingerprint: asString(row.content_fingerprint),
		versionFingerprint: asString(row.version_fingerprint),
		sourceSize: asNumber(row.source_size),
		sourceDev: asNullableNumber(row.source_dev),
		sourceIno: asNullableNumber(row.source_ino),
		mtimeMs: asNullableNumber(row.mtime_ms),
		sourceCtimeMs: asNullableNumber(row.source_ctime_ms),
		charCount: asNumber(row.char_count),
		blockCount: asNumber(row.block_count),
		chunkCount: asNumber(row.chunk_count),
		status: asString(row.status) as KnowledgeDocumentRecord['status'],
		createdAt: asNumber(row.created_at),
		updatedAt: asNumber(row.updated_at),
		indexedAt: asNumber(row.indexed_at),
	};
}

export function validateDescriptor(descriptor: DocumentDescriptor): DocumentDescriptor & { path: string } {
	if (!descriptor || typeof descriptor !== 'object') throw knowledgeError('invalid-argument', '文档描述不能为空。');
	const path = requireDocPath(descriptor.path);
	if (!DOCUMENT_KINDS.includes(descriptor.kind)) throw knowledgeError('invalid-argument', '文档类别无效：' + String(descriptor.kind));
	requireNonEmptyString(descriptor.title, '文档标题');
	requireNonEmptyString(descriptor.contentFingerprint, '内容指纹');
	requireNonEmptyString(descriptor.versionFingerprint, '版本指纹');
	const charCount = nonNegativeInteger(descriptor.charCount, '字符数');
	const blockCount = nonNegativeInteger(descriptor.blockCount, '块数');
	const chunkCount = nonNegativeInteger(descriptor.chunkCount, '分块数');
	const sourceSize = descriptor.sourceSize === undefined ? 0 : nonNegativeInteger(descriptor.sourceSize, '源文件大小');
	const optionalIdentity = (value: number | null | undefined, label: string): number | null =>
		value === undefined || value === null ? null : nonNegativeInteger(value, label);
	const sourceDev = optionalIdentity(descriptor.sourceDev, '源文件设备号');
	const sourceIno = optionalIdentity(descriptor.sourceIno, '源文件 inode');
	const status = descriptor.status ?? 'indexed';
	if (!['indexed', 'partial', 'failed'].includes(status)) throw knowledgeError('invalid-argument', '文档状态无效：' + String(status));
	return {
		...descriptor,
		path,
		charCount,
		blockCount,
		chunkCount,
		sourceSize,
		sourceDev,
		sourceIno,
		status,
		...(descriptor.mtimeMs === undefined || descriptor.mtimeMs === null ? { mtimeMs: null } : { mtimeMs: descriptor.mtimeMs }),
		...(descriptor.sourceCtimeMs === undefined || descriptor.sourceCtimeMs === null
			? { sourceCtimeMs: null } : { sourceCtimeMs: descriptor.sourceCtimeMs }),
	};
}

export interface NormalizedChunk {
	index: number;
	text: string;
	contentHash: string;
	locator: string;
	headingPath: string;
	blockIndexes: string;
}

export function validateChunks(chunks: readonly KnowledgeChunkInput[]): NormalizedChunk[] {
	if (!isArrayValue(chunks)) throw knowledgeError('invalid-argument', '分块列表必须是数组。');
	const seen = new Set<number>();
	return chunks.map((chunk, position) => {
		if (!chunk || typeof chunk !== 'object') throw knowledgeError('invalid-argument', `第 ${position + 1} 个分块格式无效。`);
		if (!Number.isInteger(chunk.index) || chunk.index < 0) throw knowledgeError('invalid-argument', '分块序号必须是非负整数。');
		if (seen.has(chunk.index)) throw knowledgeError('invalid-argument', `分块序号重复：${chunk.index}`);
		seen.add(chunk.index);
		if (typeof chunk.text !== 'string' || !chunk.text) throw knowledgeError('invalid-argument', `分块 ${chunk.index} 文本不能为空。`);
		requireNonEmptyString(chunk.contentHash, '分块内容指纹');
		if (!chunk.locator || typeof chunk.locator !== 'object' || typeof chunk.locator.path !== 'string' || !chunk.locator.path) {
			throw knowledgeError('invalid-argument', `分块 ${chunk.index} 缺少来源定位。`);
		}
		const headingPath: string[] = isArrayValue(chunk.headingPath) ? chunk.headingPath : [];
		const blockIndexes: number[] = isArrayValue(chunk.blockIndexes) ? chunk.blockIndexes : [];
		if (headingPath.some((item) => typeof item !== 'string')) throw knowledgeError('invalid-argument', '标题路径必须是字符串数组。');
		if (blockIndexes.some((item) => !Number.isInteger(item) || item < 0)) throw knowledgeError('invalid-argument', '块序号列表无效。');
		return {
			index: chunk.index,
			text: chunk.text,
			contentHash: chunk.contentHash,
			locator: jsonStringify(chunk.locator, '分块定位'),
			headingPath: JSON.stringify(headingPath),
			blockIndexes: JSON.stringify(blockIndexes),
		};
	});
}

export function validateKnowledgePoint(point: KnowledgePointInput, index: number): KnowledgePointInput {
	if (!point || typeof point !== 'object') throw knowledgeError('invalid-argument', `第 ${index + 1} 个知识点格式无效。`);
	const key = requireNonEmptyString(point.key, '知识点键');
	const title = requireNonEmptyString(point.title, '知识点标题');
	const keywords = point.keywords ?? [];
	if (!isArrayValue(keywords) || (keywords as unknown[]).some((item) => typeof item !== 'string')) throw knowledgeError('invalid-argument', '知识点关键词必须是字符串数组。');
	const chunkIndexes = point.chunkIndexes ?? [];
	if (!isArrayValue(chunkIndexes) || (chunkIndexes as unknown[]).some((item) => !Number.isInteger(item) || (item as number) < 0)) {
		throw knowledgeError('invalid-argument', '知识点关联分块序号无效。');
	}
	if (point.locator !== undefined) jsonStringify(point.locator, '知识点定位');
	const metadata = point.metadata ?? {};
	if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw knowledgeError('invalid-argument', '知识点元数据必须是对象。');
	jsonStringify(metadata, '知识点元数据');
	return {
		...point,
		key,
		title,
		keywords: [...keywords],
		chunkIndexes: [...chunkIndexes],
		metadata,
	};
}

export function validateEntity(entity: EntityInput, index: number): EntityInput {
	if (!entity || typeof entity !== 'object') throw knowledgeError('invalid-argument', `第 ${index + 1} 个实体格式无效。`);
	const key = requireNonEmptyString(entity.key, '实体键');
	const name = requireNonEmptyString(entity.name, '实体名称');
	const type = requireNonEmptyString(entity.type, '实体类别');
	const aliases = entity.aliases ?? [];
	if (!isArrayValue(aliases) || (aliases as unknown[]).some((item) => typeof item !== 'string')) throw knowledgeError('invalid-argument', '实体别名必须是字符串数组。');
	if (entity.locator !== undefined) jsonStringify(entity.locator, '实体定位');
	const metadata = entity.metadata ?? {};
	if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw knowledgeError('invalid-argument', '实体元数据必须是对象。');
	jsonStringify(metadata, '实体元数据');
	return { ...entity, key, name, type, aliases: [...aliases], metadata };
}

export function validateRelation(relation: RelationInput, index: number): RelationInput {
	if (!relation || typeof relation !== 'object') throw knowledgeError('invalid-argument', `第 ${index + 1} 个关系统格式无效。`);
	const key = requireNonEmptyString(relation.key, '关系键');
	if (!ENDPOINT_KINDS.includes(relation.sourceKind) || !ENDPOINT_KINDS.includes(relation.targetKind)) {
		throw knowledgeError('invalid-argument', '关系端点类别只能是 entity 或 knowledge。');
	}
	const sourceKey = requireNonEmptyString(relation.sourceKey, '关系起点键');
	const targetKey = requireNonEmptyString(relation.targetKey, '关系终点键');
	const type = requireNonEmptyString(relation.type, '关系类型');
	if (relation.weight !== undefined && (typeof relation.weight !== 'number' || !Number.isFinite(relation.weight))) {
		throw knowledgeError('invalid-argument', '关系权重必须是有限数值。');
	}
	if (relation.locator !== undefined) jsonStringify(relation.locator, '关系定位');
	const metadata = relation.metadata ?? {};
	if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw knowledgeError('invalid-argument', '关系元数据必须是对象。');
	jsonStringify(metadata, '关系元数据');
	return { ...relation, key, sourceKey, targetKey, type, metadata };
}

export interface NormalizedGraph {
	knowledgePoints: KnowledgePointInput[];
	entities: EntityInput[];
	relations: RelationInput[];
}

export function validateGraph(graph: Partial<KnowledgeGraphInput>): NormalizedGraph {
	const points = (graph.knowledgePoints ?? []).map(validateKnowledgePoint);
	const entities = (graph.entities ?? []).map(validateEntity);
	const relations = (graph.relations ?? []).map(validateRelation);
	const pointKeys = new Set<string>();
	for (const point of points) {
		if (pointKeys.has(point.key)) throw knowledgeError('invalid-argument', '知识点键重复：' + point.key);
		pointKeys.add(point.key);
	}
	const entityKeys = new Set<string>();
	for (const entity of entities) {
		if (entityKeys.has(entity.key)) throw knowledgeError('invalid-argument', '实体键重复：' + entity.key);
		entityKeys.add(entity.key);
	}
	const relationKeys = new Set<string>();
	for (const relation of relations) {
		if (relationKeys.has(relation.key)) throw knowledgeError('invalid-argument', '关系键重复：' + relation.key);
		relationKeys.add(relation.key);
		const sourceExists = relation.sourceKind === 'entity' ? entityKeys.has(relation.sourceKey) : pointKeys.has(relation.sourceKey);
		const targetExists = relation.targetKind === 'entity' ? entityKeys.has(relation.targetKey) : pointKeys.has(relation.targetKey);
		if (!sourceExists || !targetExists) {
			throw knowledgeError('invalid-argument', `关系 ${relation.key} 引用了不存在的端点。`, {
				details: { relation: relation.key, source: relation.sourceKey, target: relation.targetKey },
			});
		}
	}
	return { knowledgePoints: points, entities: entities, relations };
}

export function mapBuildJob(row: Record<string, unknown>): BuildJobRecord {
	return {
		id: asString(row.id),
		scope: parseJson<unknown>(row.scope, null),
		status: asString(row.status) as BuildStatus,
		total: asNumber(row.total),
		processed: asNumber(row.processed),
		skipped: asNumber(row.skipped),
		failed: asNumber(row.failed),
		error: asNullableString(row.error),
		startedAt: asNumber(row.started_at),
		updatedAt: asNumber(row.updated_at),
		finishedAt: asNullableNumber(row.finished_at),
		usage: {
			calls: asNumber(row.usage_calls),
			inputTokens: asNumber(row.usage_input_tokens),
			outputTokens: asNumber(row.usage_output_tokens),
		},
	};
}

export function mapFailure(row: Record<string, unknown>): FailureRecord {
	return {
		id: asNumber(row.id),
		jobId: asNullableString(row.job_id),
		path: asNullableString(row.path),
		stage: asString(row.stage),
		code: asString(row.code) as FailureRecord['code'],
		message: asString(row.message),
		details: parseJson<Record<string, unknown>>(row.details, {}),
		createdAt: asNumber(row.created_at),
	};
}

export function mapUsage(row: Record<string, unknown>): UsageRecord {
	return {
		id: asNumber(row.id),
		jobId: asNullableString(row.job_id),
		docId: asNullableString(row.doc_id),
		stage: asString(row.stage),
		model: asNullableString(row.model),
		calls: asNumber(row.calls),
		inputTokens: asNumber(row.input_tokens),
		outputTokens: asNumber(row.output_tokens),
		metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
		createdAt: asNumber(row.created_at),
	};
}

export interface StoredVectorRow {
	kind: VectorKind;
	ownerKey: string;
	model: string;
	dimensions: number;
	vector: Uint8Array;
	contentHash: string;
	createdAt: number;
	updatedAt: number;
}

/** SQLite 的 LIKE 对 ASCII 不区分大小写，路径段前缀必须改用区分大小写的 substr/长度比较。 */
export function pathPrefixFilter(column: string, prefix: string, includeSelf = true): { sql: string; params: string[] } {
	if (includeSelf) {
		return { sql: `(${column} = ? OR substr(${column}, 1, length(?) + 1) = ?)`, params: [prefix, prefix, prefix + '/'] };
	}
	return { sql: `substr(${column}, 1, length(?) + 1) = ?`, params: [prefix, prefix + '/'] };
}

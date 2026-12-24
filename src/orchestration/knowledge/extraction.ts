import { sha256Hex } from './hashing';
import {
	knowledgeError,
	type ChunkLocator,
	type EntityInput,
	type KnowledgePointInput,
	type ParsedChunk,
	type RelationInput,
} from './types';
import type { KnowledgeModelChoice } from './config';

export const KNOWLEDGE_EXTRACTION_PROMPT_VERSION = 'v1';

export interface KnowledgeChunkSource {
	index: number;
	text: string;
	contentHash: string;
	headingPath: string[];
	locator: ChunkLocator;
	blockIndexes: number[];
}

export interface ExtractedKnowledgePoint {
	title: string;
	summary: string;
	content: string;
	category: string;
	keywords: string[];
}

export interface ExtractedEntity {
	name: string;
	type: string;
	description: string;
	aliases: string[];
}

export interface ExtractedEndpoint {
	kind: 'entity' | 'knowledge';
	name: string;
}

export interface ExtractedRelation {
	source: ExtractedEndpoint;
	target: ExtractedEndpoint;
	type: string;
	description: string;
}

export interface ParsedExtraction {
	knowledgePoint: ExtractedKnowledgePoint;
	entities: ExtractedEntity[];
	relations: ExtractedRelation[];
}

export interface ChunkExtractionBundle {
	knowledgePoint: KnowledgePointInput;
	entities: EntityInput[];
	relations: RelationInput[];
}

const object = (properties: Record<string, unknown>) => ({
	type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const array = (items: Record<string, unknown>) => ({ type: 'array', items });

const endpointSchema = object({ kind: { type: 'string', enum: ['entity', 'knowledge'] }, name: { type: 'string' } });

/** 模型响应结构（与本地严格校验一致）。 */
export const extractionResponseSchema = object({
	knowledgePoint: object({
		title: { type: 'string' },
		summary: { type: 'string' },
		content: { type: 'string' },
		category: { type: 'string' },
		keywords: array({ type: 'string' }),
	}),
	entities: array(object({
		name: { type: 'string' },
		type: { type: 'string' },
		description: { type: 'string' },
		aliases: array({ type: 'string' }),
	})),
	relations: array(object({
		source: endpointSchema,
		target: endpointSchema,
		type: { type: 'string' },
		description: { type: 'string' },
	})),
});

export const queryEntitiesResponseSchema = object({ entities: array({ type: 'string' }) });
export const rerankResponseSchema = object({ ranking: array({ type: 'integer' }) });

/** 批量提炼响应结构：每项在单块结构外只多一个片段编号。 */
export const batchExtractionResponseSchema = object({
	results: array(object({
		id: { type: 'string' },
		...(extractionResponseSchema.properties as Record<string, unknown>),
	})),
});

/**
 * 逐块提炼的任务指令（单块与批量共用，逐字一致）。
 * 批量只是传输层打包：每块的语义要求不变，提示词版本号因此不升级，存量知识点可继续复用。
 */
const EXTRACTION_TASK_LINES = [
	'请只根据片段内容提炼 1 个知识点，以及片段中出现的若干类型化实体和它们之间的关系。',
	'要求：title 简明；summary 概述要点；content 完整但忠实于原文；category 是知识分类；keywords 是 3-8 个关键词。',
	'entities 至少覆盖片段中的主要人物、组织、概念、技术、产品或地点，type 用简短类别名（如 人物、组织、技术、概念、项目、地点）。',
	'relations 的 source/target 使用 {"kind":"entity"|"knowledge","name":"..."}；kind 为 entity 时 name 必须等于 entities 中的某个 name；',
	'kind 为 knowledge 时 name 必须等于 knowledgePoint.title。relation 的 type 用简短动词或关系名。',
	'内容可使用简体中文或英文；不要编造片段中没有的信息；不要添加额外字段。',
] as const;

export function extractionSystemPrompt(): string {
	return [
		'你是本地知识库的整理助手。你会收到一篇文档中一个片段及其来源信息。',
		EXTRACTION_TASK_LINES[0],
		'只输出一个合法 JSON 对象，不要输出解释、Markdown 代码块或多余文字。字段固定为：',
		'{"knowledgePoint":{"title":"","summary":"","content":"","category":"","keywords":[]},',
		'"entities":[{"name":"","type":"","description":"","aliases":[]}],',
		'"relations":[{"source":{"kind":"entity","name":""},"target":{"kind":"knowledge","name":""},"type":"","description":""}]}',
		...EXTRACTION_TASK_LINES.slice(1),
	].join('\n');
}

/** 批量提炼系统提示词：逐块任务指令与单块逐字一致，只增加独立性与批量输出协议。 */
export function batchExtractionSystemPrompt(): string {
	return [
		'你是本地知识库的整理助手。你会收到同一篇文档中的多个片段，每个片段带唯一的片段编号。',
		'各片段相互独立：只根据各自片段的内容分别提炼，不要跨片段参照、合并或互相补充。',
		...EXTRACTION_TASK_LINES,
		'只输出一个合法 JSON 对象，不要输出解释、Markdown 代码块或多余文字。字段固定为：',
		'{"results":[{"id":"片段编号","knowledgePoint":{"title":"","summary":"","content":"","category":"","keywords":[]},',
		'"entities":[{"name":"","type":"","description":"","aliases":[]}],',
		'"relations":[{"source":{"kind":"entity","name":""},"target":{"kind":"knowledge","name":""},"type":"","description":""}]}]}',
		'results 必须对收到的每个片段编号各输出恰好一项，不得遗漏、重复或编造编号；每项内 knowledgePoint、entities、relations 的结构与单片段要求完全一致。',
	].join('\n');
}

export interface BatchExtractionChunk {
	/** 片段编号：直接使用内容指纹，保证同文档内唯一且可回执核对。 */
	id: string;
	headingPath: string[];
	text: string;
}

export function batchExtractionUserPrompt(input: { path: string; title: string; chunks: readonly BatchExtractionChunk[] }): string {
	return JSON.stringify({
		文档标题: input.title,
		文档路径: input.path,
		片段列表: input.chunks.map((chunk) => ({
			片段编号: chunk.id,
			标题路径: chunk.headingPath,
			片段原文: chunk.text,
		})),
	});
}

export function extractionUserPrompt(input: { path: string; title: string; headingPath: readonly string[]; text: string }): string {
	return JSON.stringify({
		文档标题: input.title,
		文档路径: input.path,
		标题路径: input.headingPath,
		片段原文: input.text,
	});
}

export function queryEntitiesSystemPrompt(): string {
	return [
		'你从用户问题中抽取用于知识库检索的实体与关键词（人名、组织、概念、技术、项目、地点、别名等）。',
		'只输出一个合法 JSON 对象：{"entities":["..."]}，最多 12 项，不要输出解释或代码块。内容可使用中文或英文。',
	].join('\n');
}

export function rerankSystemPrompt(): string {
	return [
		'你是知识库检索结果重排助手。根据用户问题，对候选知识点的标题和摘要按相关度从高到低排序。',
		'只输出一个合法 JSON 对象：{"ranking":[候选编号...]}，必须包含全部候选编号且不重复，不要输出解释或代码块。',
	].join('\n');
}

export function rerankUserPrompt(query: string, candidates: readonly { title: string; summary: string }[]): string {
	return JSON.stringify({
		问题: query,
		候选: candidates.map((candidate, index) => ({ i: index, 标题: candidate.title, 摘要: candidate.summary })),
	});
}

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
		&& Object.keys(value as object).length === keys.length
		&& keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function readString(value: unknown, label: string, maxLength: number): string {
	if (typeof value !== 'string') throw knowledgeError('model-invalid-response', label + ' 必须是字符串。');
	const text = value.trim();
	if (!text) throw knowledgeError('model-invalid-response', label + ' 不能为空。');
	if (text.length > maxLength) throw knowledgeError('model-invalid-response', label + ' 超过长度上限。');
	if (text.includes('\0')) throw knowledgeError('model-invalid-response', label + ' 包含非法字符。');
	return text;
}

function readText(value: unknown, label: string, maxLength: number): string {
	if (typeof value !== 'string') throw knowledgeError('model-invalid-response', label + ' 必须是字符串。');
	const text = value.trim();
	if (text.length > maxLength) throw knowledgeError('model-invalid-response', label + ' 超过长度上限。');
	if (text.includes('\0')) throw knowledgeError('model-invalid-response', label + ' 包含非法字符。');
	return text;
}

function readStringArray(value: unknown, label: string, maxItems: number, maxLength: number): string[] {
	if (!Array.isArray(value)) throw knowledgeError('model-invalid-response', label + ' 必须是字符串数组。');
	if (value.length > maxItems) throw knowledgeError('model-invalid-response', label + ' 数量超过上限。');
	const result: string[] = [];
	for (const item of value) {
		if (typeof item !== 'string') throw knowledgeError('model-invalid-response', label + ' 必须是字符串数组。');
		const text = item.trim();
		if (!text || text.includes('\0')) continue;
		if (text.length > maxLength) throw knowledgeError('model-invalid-response', label + ' 单项超过长度上限。');
		if (!result.includes(text)) result.push(text);
	}
	return result;
}

/** 严格解析模型返回的 JSON；允许单个 JSON 代码块，其余前后缀文本一律拒绝。 */
export function parseJsonResponse(content: string): unknown {
	if (typeof content !== 'string') throw knowledgeError('model-invalid-response', '模型响应不是文本。');
	let text = content.trim();
	if (!text) throw knowledgeError('model-invalid-response', '模型响应为空。');
	if (text.startsWith('```')) {
		const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/u.exec(text);
		if (!match) throw knowledgeError('model-invalid-response', '模型响应包含无法解析的代码块。');
		text = match[1]!.trim();
	}
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw knowledgeError('model-invalid-response', '模型响应不是合法 JSON。');
	}
}

function readEndpoint(raw: unknown, label: string): ExtractedEndpoint {
	if (!exact(raw, ['kind', 'name'])) throw knowledgeError('model-invalid-response', label + ' 结构无效。');
	if (raw.kind !== 'entity' && raw.kind !== 'knowledge') throw knowledgeError('model-invalid-response', label + ' 的 kind 无效。');
	return { kind: raw.kind, name: readString(raw.name, label + '.name', 200) };
}

/** 严格校验提炼响应；任何字段缺失、类型错误、悬空关系或超限都会拒绝。 */
export function parseExtractionResponse(raw: unknown): ParsedExtraction {
	if (!exact(raw, ['knowledgePoint', 'entities', 'relations'])) {
		throw knowledgeError('model-invalid-response', '提炼响应必须且只能包含 knowledgePoint、entities、relations。');
	}
	const point = raw.knowledgePoint;
	if (!exact(point, ['title', 'summary', 'content', 'category', 'keywords'])) {
		throw knowledgeError('model-invalid-response', 'knowledgePoint 字段无效。');
	}
	const knowledgePoint: ExtractedKnowledgePoint = {
		title: readString(point.title, 'knowledgePoint.title', 200),
		summary: readString(point.summary, 'knowledgePoint.summary', 1000),
		content: readString(point.content, 'knowledgePoint.content', 8000),
		category: readString(point.category, 'knowledgePoint.category', 100),
		keywords: readStringArray(point.keywords, 'knowledgePoint.keywords', 20, 64),
	};
	if (!Array.isArray(raw.entities) || raw.entities.length > 16) {
		throw knowledgeError('model-invalid-response', 'entities 必须是不超过 16 项的数组。');
	}
	const entities: ExtractedEntity[] = raw.entities.map((item, index) => {
		if (!exact(item, ['name', 'type', 'description', 'aliases'])) {
			throw knowledgeError('model-invalid-response', `第 ${index + 1} 个实体字段无效。`);
		}
		return {
			name: readString(item.name, `entities[${index}].name`, 120),
			type: readString(item.type, `entities[${index}].type`, 60),
			description: readText(item.description, `entities[${index}].description`, 1000),
			aliases: readStringArray(item.aliases, `entities[${index}].aliases`, 10, 120),
		};
	});
	if (!Array.isArray(raw.relations) || raw.relations.length > 32) {
		throw knowledgeError('model-invalid-response', 'relations 必须是不超过 32 项的数组。');
	}
	const entityNames = new Set(entities.map((entity) => normalizeKey(entity.name)));
	const pointName = normalizeKey(knowledgePoint.title);
	const relations: ExtractedRelation[] = raw.relations.map((item, index) => {
		if (!exact(item, ['source', 'target', 'type', 'description'])) {
			throw knowledgeError('model-invalid-response', `第 ${index + 1} 个关系字段无效。`);
		}
		const source = readEndpoint(item.source, `relations[${index}].source`);
		const target = readEndpoint(item.target, `relations[${index}].target`);
		for (const endpoint of [source, target]) {
			if (endpoint.kind === 'entity' && !entityNames.has(normalizeKey(endpoint.name))) {
				throw knowledgeError('model-invalid-response', `关系引用了不存在的实体：${endpoint.name}`);
			}
			if (endpoint.kind === 'knowledge' && normalizeKey(endpoint.name) !== pointName) {
				throw knowledgeError('model-invalid-response', `关系引用的知识点名称与标题不一致：${endpoint.name}`);
			}
		}
		return {
			source,
			target,
			type: readString(item.type, `relations[${index}].type`, 80),
			description: readText(item.description, `relations[${index}].description`, 1000),
		};
	});
	return { knowledgePoint, entities, relations };
}

export function parseExtractionContent(content: string): ParsedExtraction {
	return parseExtractionResponse(parseJsonResponse(content));
}

export interface BatchExtractionParseResult {
	/** 校验通过的逐块结果，键为片段编号（内容指纹）。 */
	results: Map<string, ParsedExtraction>;
	/** 缺失、重复或校验失败的片段编号；调用方只对这些块走单块重试。 */
	failedIds: string[];
}

/**
 * 严格解析批量提炼响应，允许部分成功：
 * - 整包 JSON 非法、结构不符或出现未知编号 → 抛出，调用方整包降级为单块调用；
 * - 单块字段校验失败或编号重复 → 该块进入 failedIds，其余块照常采用。
 */
export function parseBatchExtractionContent(content: string, expectedIds: readonly string[]): BatchExtractionParseResult {
	const raw = parseJsonResponse(content);
	if (!exact(raw, ['results'])) throw knowledgeError('model-invalid-response', '批量提炼响应必须只包含 results。');
	if (!Array.isArray(raw.results) || raw.results.length > expectedIds.length) {
		throw knowledgeError('model-invalid-response', '批量提炼结果数量与请求片段不一致。');
	}
	const expected = new Set(expectedIds);
	const results = new Map<string, ParsedExtraction>();
	const duplicated = new Set<string>();
	for (const item of raw.results) {
		if (!exact(item, ['id', 'knowledgePoint', 'entities', 'relations'])) {
			throw knowledgeError('model-invalid-response', '批量提炼结果项结构无效。');
		}
		const id = typeof item.id === 'string' ? item.id.trim() : '';
		if (!id || !expected.has(id)) throw knowledgeError('model-invalid-response', '批量提炼返回了未知的片段编号。');
		if (results.has(id) || duplicated.has(id)) {
			results.delete(id);
			duplicated.add(id);
			continue;
		}
		try {
			results.set(id, parseExtractionResponse({
				knowledgePoint: item.knowledgePoint,
				entities: item.entities,
				relations: item.relations,
			}));
		} catch {
			// 单块失败不放大：留给单块路径重试。
		}
	}
	return { results, failedIds: expectedIds.filter((id) => !results.has(id)) };
}

export function parseQueryEntitiesContent(content: string): string[] {
	const raw = parseJsonResponse(content);
	if (!exact(raw, ['entities'])) throw knowledgeError('model-invalid-response', '实体抽取响应必须只包含 entities。');
	const list = readStringArray(raw.entities, 'entities', 12, 120);
	return list.slice(0, 12);
}

export function parseRerankContent(content: string, count: number): number[] {
	const raw = parseJsonResponse(content);
	if (!exact(raw, ['ranking'])) throw knowledgeError('model-invalid-response', '重排响应必须只包含 ranking。');
	if (!Array.isArray(raw.ranking) || raw.ranking.length !== count) throw knowledgeError('model-invalid-response', '重排数量与候选不一致。');
	const seen = new Set<number>();
	const ranking = raw.ranking.map((item) => {
		if (typeof item !== 'number' || !Number.isInteger(item) || item < 0 || item >= count || seen.has(item)) {
			throw knowledgeError('model-invalid-response', '重排编号无效或重复。');
		}
		seen.add(item);
		return item;
	});
	return ranking;
}

export function normalizeKey(value: string): string {
	return value.normalize('NFKC').trim().toLowerCase();
}

export function extractionModelId(choice: KnowledgeModelChoice): string {
	return `${KNOWLEDGE_EXTRACTION_PROMPT_VERSION}:${choice.providerId}/${choice.model}`;
}

function shortHash(value: string): string {
	return sha256Hex(value).slice(0, 16);
}

/** 把严格校验后的提炼结果映射为数据库输入；键由内容指纹决定，便于增量复用向量。 */
export function buildChunkExtractionBundle(
	chunk: KnowledgeChunkSource,
	extraction: ParsedExtraction,
	context: { extractor: string },
): ChunkExtractionBundle {
	const pointKey = 'kp:' + chunk.contentHash.slice(0, 24);
	const point: KnowledgePointInput = {
		key: pointKey,
		title: extraction.knowledgePoint.title,
		summary: extraction.knowledgePoint.summary,
		content: extraction.knowledgePoint.content,
		category: extraction.knowledgePoint.category,
		keywords: extraction.knowledgePoint.keywords,
		locator: { ...chunk.locator },
		chunkIndexes: [chunk.index],
		metadata: {
			sourceHash: chunk.contentHash,
			sourceChunkIndex: chunk.index,
			extractor: context.extractor,
		},
	};
	const entitiesByKey = new Map<string, EntityInput>();
	const entityKeyByName = new Map<string, string>();
	for (const entity of extraction.entities) {
		const normalized = normalizeKey(entity.name) + '\0' + normalizeKey(entity.type);
		const key = 'ent:' + chunk.contentHash.slice(0, 8) + ':' + shortHash(normalized);
		const existing = entitiesByKey.get(key);
		if (existing) {
			const aliases = [...new Set([...(existing.aliases ?? []), ...entity.aliases])].slice(0, 10);
			entitiesByKey.set(key, { ...existing, aliases, description: existing.description || entity.description });
		} else {
			entitiesByKey.set(key, {
				key,
				name: entity.name,
				type: entity.type,
				description: entity.description || undefined,
				aliases: [...entity.aliases],
				locator: { ...chunk.locator },
				metadata: {
					sourceHash: chunk.contentHash,
					sourceChunkIndex: chunk.index,
					extractor: context.extractor,
				},
			});
		}
		const normalizedName = normalizeKey(entity.name);
		if (!entityKeyByName.has(normalizedName)) entityKeyByName.set(normalizedName, key);
	}
	const relationsByKey = new Map<string, RelationInput>();
	for (const relation of extraction.relations) {
		const resolve = (endpoint: ExtractedEndpoint): { kind: 'entity' | 'knowledge'; key: string } => {
			if (endpoint.kind === 'knowledge') return { kind: 'knowledge', key: pointKey };
			const key = entityKeyByName.get(normalizeKey(endpoint.name));
			if (!key) throw knowledgeError('model-invalid-response', '关系引用了不存在的实体：' + endpoint.name);
			return { kind: 'entity', key };
		};
		const source = resolve(relation.source);
		const target = resolve(relation.target);
		const key = 'rel:' + chunk.contentHash.slice(0, 8) + ':' + shortHash(
			[source.kind, source.key, target.kind, target.key, normalizeKey(relation.type)].join('\0'),
		);
		if (relationsByKey.has(key)) continue;
		relationsByKey.set(key, {
			key,
			sourceKind: source.kind,
			sourceKey: source.key,
			targetKind: target.kind,
			targetKey: target.key,
			type: relation.type,
			description: relation.description || undefined,
			locator: { ...chunk.locator },
			metadata: {
				sourceHash: chunk.contentHash,
				sourceChunkIndex: chunk.index,
				extractor: context.extractor,
			},
		});
	}
	return { knowledgePoint: point, entities: [...entitiesByKey.values()], relations: [...relationsByKey.values()] };
}

export function knowledgePointEmbeddingText(point: Pick<KnowledgePointInput, 'title' | 'summary' | 'content' | 'category' | 'keywords'>): string {
	return [
		point.title,
		point.summary ?? '',
		point.category ?? '',
		(point.keywords ?? []).join(' '),
		point.content ?? '',
	].filter((part) => Boolean(part)).join('\n');
}

export function entityEmbeddingText(entity: Pick<EntityInput, 'name' | 'type' | 'description' | 'aliases'>): string {
	return [entity.name, entity.type, entity.description ?? '', (entity.aliases ?? []).join(' ')].filter(Boolean).join('\n');
}

export function relationEmbeddingText(
	relation: Pick<RelationInput, 'type' | 'description'>,
	endpoints: { source?: string; target?: string },
): string {
	return [endpoints.source ?? '', relation.type, endpoints.target ?? '', relation.description ?? ''].filter(Boolean).join('\n');
}

/** 判断旧文档中的知识点是否由当前提炼模型与提示版本生成。 */
export function extractionMatches(point: { metadata: Record<string, unknown> }, extractor: string): boolean {
	return point.metadata?.extractor === extractor && typeof point.metadata?.sourceHash === 'string';
}

export function chunkSourceOfParsed(chunk: ParsedChunk): KnowledgeChunkSource {
	return {
		index: chunk.index,
		text: chunk.text,
		contentHash: chunk.contentHash,
		headingPath: chunk.headingPath,
		locator: chunk.locator,
		blockIndexes: chunk.blockIndexes,
	};
}
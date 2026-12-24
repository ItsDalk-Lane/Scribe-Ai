import { createHash } from 'node:crypto';
import type { EntityInput, KnowledgePointInput, RelationInput } from './types';

export function sha256Hex(value: string | Uint8Array): string {
	return createHash('sha256').update(value).digest('hex');
}

/** 分块内容指纹：标题路径与正文共同决定，标题变化时对应向量不会误复用。 */
export function chunkContentHash(text: string, headingPath: readonly string[] = []): string {
	return sha256Hex((headingPath.length ? headingPath.join(' › ') + '\n' : '') + text);
}

/** 标题向量内容指纹：仅由知识点自己的标题决定，用于知识点改名时让旧标题向量失效。 */
export function titleContentHash(title: string): string {
	return sha256Hex('title\n' + title);
}

export function knowledgePointContentHash(point: Pick<KnowledgePointInput, 'title' | 'summary' | 'category' | 'keywords' | 'content'>): string {
	return sha256Hex(JSON.stringify([
		point.title,
		point.summary ?? '',
		point.category ?? '',
		point.keywords ?? [],
		point.content ?? '',
	]));
}

export function entityContentHash(entity: Pick<EntityInput, 'name' | 'type' | 'description' | 'aliases'>): string {
	return sha256Hex(JSON.stringify([
		entity.name,
		entity.type,
		entity.description ?? '',
		entity.aliases ?? [],
	]));
}

export function relationContentHash(relation: Pick<RelationInput, 'sourceKind' | 'sourceKey' | 'targetKind' | 'targetKey' | 'type' | 'description'>): string {
	return sha256Hex(JSON.stringify([
		relation.sourceKind,
		relation.sourceKey,
		relation.targetKind,
		relation.targetKey,
		relation.type,
		relation.description ?? '',
	]));
}

/** 版本指纹：解析器或分块上限变化时自动失效旧缓存。 */
export function versionFingerprint(parserVersion: string, kind: string, maxCharsPerChunk: number, contentFingerprint: string): string {
	return sha256Hex([parserVersion, kind, String(maxCharsPerChunk), contentFingerprint].join('\0'));
}

const MAX_VECTOR_DIMENSIONS = 8192;

/** 将向量编码为小端 float32 BLOB；同时校验维度与有限数值。 */
export function encodeVector(values: ArrayLike<number>): { blob: Uint8Array; dimensions: number } {
	const dimensions = values.length;
	if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > MAX_VECTOR_DIMENSIONS) {
		throw new Error(`向量维度必须在 1 到 ${MAX_VECTOR_DIMENSIONS} 之间。`);
	}
	const buffer = Buffer.alloc(dimensions * 4);
	for (let i = 0; i < dimensions; i++) {
		const value = Number(values[i]);
		if (!Number.isFinite(value)) throw new Error('向量包含非有限数值。');
		buffer.writeFloatLE(value, i * 4);
	}
	return { blob: buffer, dimensions };
}

export function decodeVector(blob: Uint8Array): Float32Array {
	if (blob.byteLength % 4 !== 0) throw new Error('向量数据长度无效。');
	const buffer = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
	const result = new Float32Array(buffer.byteLength / 4);
	for (let i = 0; i < result.length; i++) result[i] = buffer.readFloatLE(i * 4);
	return result;
}

export { MAX_VECTOR_DIMENSIONS };
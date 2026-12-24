import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { brotliDecompressSync, constants, createBrotliDecompress, createGunzip, gunzipSync } from 'node:zlib';

export const recordBlockBytes = 65_536;
export const textCompression = {
	params: {
		[constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
		[constants.BROTLI_PARAM_QUALITY]: 9,
	},
};

export function isArchive(path: string) {
	return path.endsWith('.br') || path.endsWith('.gz');
}

export function archiveDecoder(path: string, chunkSize?: number) {
	if (path.endsWith('.br')) return createBrotliDecompress({ chunkSize });
	if (path.endsWith('.gz')) return createGunzip({ chunkSize });
	throw new Error('对话归档格式无效。');
}

export function decodeArchive(path: string, bytes: Buffer) {
	if (path.endsWith('.br')) return brotliDecompressSync(bytes);
	if (path.endsWith('.gz')) return gunzipSync(bytes);
	return bytes;
}

// 文件句柄由外层统一关闭。直接逐块读取，避免流水线销毁读取流时再次关闭同一个句柄。
export async function* archiveBlocks(file: FileHandle) {
	let position = 0;
	for (;;) {
		// 解压器可能仍在使用上一个输入块。
		const buffer = Buffer.allocUnsafe(recordBlockBytes);
		const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
		if (!bytesRead) return;
		position += bytesRead;
		yield bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
	}
}

// 归档的字节位置一律指向解压后的正文。即使观察者提前结束，也要完整读完压缩流，发现尾部截断。
export async function inflate(file: FileHandle, path: string, consume: (chunk: Buffer) => void | Promise<void>) {
	await pipeline(archiveBlocks(file), archiveDecoder(path, recordBlockBytes),
		async (source: AsyncIterable<Buffer>) => {
			for await (const chunk of source) await consume(chunk);
		});
}

// 迁移可以在旧正文后追加记录，只核对指定长度的前缀时也要完整解码到末尾。
export async function archiveDigest(file: FileHandle, path: string, limit = Infinity) {
	const hash = createHash('sha256');
	let size = 0, last: number | undefined;
	await inflate(file, path, chunk => {
		const bytes = Math.min(chunk.length, limit - size);
		if (bytes > 0) {
			hash.update(chunk.subarray(0, bytes));
			last = chunk[bytes - 1];
			size += bytes;
		}
	});
	return { size, hash: hash.digest('hex'), last };
}

// 旧排序页的 1、2 位仍表示首段和末段的 Gzip。避免将原页误读为 Brotli。
export const firstBrotli = 32;
export function validArchiveFlags(flags: number, parts: number) {
	const first = 1 | firstBrotli, last = first << 1;
	return (flags & first) !== first && (flags & last) !== last
		&& (parts > 0 || !(flags & first)) && (parts > 1 || !(flags & last));
}

export function archiveFlag(path?: string) {
	return path?.endsWith('.br') ? firstBrotli : path?.endsWith('.gz') ? 1 : 0;
}
export function archiveSuffix(flags: number) {
	return flags & firstBrotli ? '.br' : flags & 1 ? '.gz' : '';
}

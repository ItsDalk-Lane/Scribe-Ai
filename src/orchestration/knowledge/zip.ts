import { Buffer } from 'node:buffer';
import type { Entry, ZipFile } from 'yauzl';
import { knowledgeError } from './types';

export interface ZipLimits {
	maxEntries?: number;
	maxEntryBytes?: number;
	maxTotalBytes?: number;
}

const DEFAULT_MAX_ENTRIES = 4096;
const DEFAULT_MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

export interface ZipArchiveReader {
	names(): string[];
	has(name: string): boolean;
	read(name: string, maxBytes?: number): Promise<Buffer | undefined>;
	close(): void;
}

function safeEntryName(name: string): string | undefined {
	if (!name || name.includes('\\') || name.includes('\0') || name.startsWith('/')) return undefined;
	const directory = name.endsWith('/');
	const trimmed = directory ? name.slice(0, -1) : name;
	const parts = trimmed.split('/');
	if (parts.some((part) => !part || part === '.' || part === '..')) return undefined;
	return trimmed;
}

/** 打开内存中的 ZIP（DOCX/XLSX），限制条目数与解压体积并拒绝加密、链接与越界路径。 */
export async function openZipArchive(buffer: Uint8Array, limits: ZipLimits = {}): Promise<ZipArchiveReader> {
	const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const maxEntryBytes = limits.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
	const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
	const yauzl = await import('yauzl');
	let archive: ZipFile;
	try {
		archive = await yauzl.fromBufferPromise(Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength), {
			autoClose: false,
			strictFileNames: true,
			validateEntrySizes: true,
		});
	} catch {
		throw knowledgeError('corrupt-archive', '压缩包结构无效，无法解析。');
	}
	const entries = new Map<string, Entry>();
	const seen = new Set<string>();
	let count = 0;
	let total = 0;
	try {
		for await (const entry of archive.eachEntry()) {
			count++;
			if (count > maxEntries) {
				throw knowledgeError('too-many-items', `压缩包条目数超过上限（${maxEntries}）。`, { details: { item: 'zip-entries', limit: maxEntries } });
			}
			const directory = entry.fileName.endsWith('/');
			const name = safeEntryName(entry.fileName);
			if (name === undefined) throw knowledgeError('corrupt-archive', '压缩包包含不安全路径。');
			const lower = name.toLowerCase();
			if (seen.has(lower)) throw knowledgeError('corrupt-archive', '压缩包包含重复路径。');
			seen.add(lower);
			const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
			if ((mode && mode !== (directory ? 0o040000 : 0o100000)) || entry.isEncrypted() || !entry.canDecodeFileData()) {
				throw knowledgeError('corrupt-archive', '压缩包包含加密、链接或不受支持的条目。');
			}
			if (!directory) {
				total += entry.uncompressedSize;
				if (entry.uncompressedSize > maxEntryBytes || total > maxTotalBytes) {
					throw knowledgeError('file-too-large', '压缩包解压后的体积超过上限。', {
						details: { limit: maxEntryBytes, totalLimit: maxTotalBytes, actual: entry.uncompressedSize, total },
					});
				}
				entries.set(name, entry);
			}
		}
	} catch (error) {
		archive.close();
		throw error;
	}
	let closed = false;
	return {
		names: () => [...entries.keys()],
		has: (name) => entries.has(name),
		async read(name: string, readMaxBytes = maxEntryBytes): Promise<Buffer | undefined> {
			if (closed) throw knowledgeError('corrupt-archive', '压缩包已关闭。');
			const entry = entries.get(name);
			if (!entry) return undefined;
			if (entry.uncompressedSize > readMaxBytes) {
				throw knowledgeError('file-too-large', `压缩包条目超过大小上限：${name}`, { details: { entry: name, limit: readMaxBytes, actual: entry.uncompressedSize } });
			}
			try {
				const stream = await archive.openReadStreamPromise(entry);
				const chunks: Buffer[] = [];
				let length = 0;
				for await (const chunk of stream as AsyncIterable<Uint8Array>) {
					length += chunk.length;
					if (length > readMaxBytes) {
						stream.destroy();
						throw knowledgeError('file-too-large', `压缩包条目超过大小上限：${name}`, { details: { entry: name, limit: readMaxBytes } });
					}
					chunks.push(Buffer.from(chunk));
				}
				return Buffer.concat(chunks, length);
			} catch (error) {
				if (error instanceof Error && error.name === 'KnowledgeError') throw error;
				throw knowledgeError('corrupt-archive', `压缩包条目读取失败：${name}`);
			}
		},
		close() {
			if (closed) return;
			closed = true;
			archive.close();
		},
	};
}
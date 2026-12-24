import { Buffer } from 'node:buffer';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { archiveDecoder, isArchive } from './conversationArchive';
import { openStoredFile } from './jsonFile';

const invalidPath = '对话详情路径无效或已变化。';

/** 只读已经存在、物理上属于这段对话的目录与普通文件。 */
async function resolveDetail(root: string, relativePath: string) {
	const parts = relativePath ? relativePath.split('/') : [];
	if (parts.some((part) => !part || part === '.' || part === '..' || /[\\:]/u.test(part) || part.includes('\0'))) throw new Error(invalidPath);
	let path = root;
	let stat = await lstat(path);
	const uid = process.getuid?.();
	for (const part of parts) {
		if (!stat.isDirectory() || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o022) !== 0))) throw new Error(invalidPath);
		path = join(path, part);
		stat = await lstat(path);
	}
	if (await realpath(path) !== path || (uid !== undefined && (stat.uid !== uid || (stat.isDirectory() && (stat.mode & 0o022) !== 0)))) {
		throw new Error(invalidPath);
	}
	return { path, stat };
}

export async function readConversationDetail(root: string, relativePath: string, offset: number, limits: { entries: number; bytes: number }, signal: AbortSignal) {
	signal.throwIfAborted();
	const { path, stat } = await resolveDetail(root, relativePath);
	if (stat.isDirectory()) {
		const entries = (await readdir(path, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() || entry.isFile())
			.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
		const checked = await resolveDetail(root, relativePath);
		if (checked.stat.dev !== stat.dev || checked.stat.ino !== stat.ino) throw new Error(invalidPath);
		const page = entries.slice(offset, offset + limits.entries);
		signal.throwIfAborted();
		return { kind: 'directory' as const, entries: page.map((entry) => ({
			name: entry.name, kind: entry.isDirectory() ? 'directory' as const : 'file' as const,
		})), nextOffset: offset + page.length < entries.length ? offset + page.length : undefined };
	}
	if (!stat.isFile() || stat.nlink !== 1) throw new Error(invalidPath);
	const opened = await openStoredFile(path, true);
	try {
		const checked = await resolveDetail(root, relativePath);
		if (checked.stat.dev !== opened.stat.dev || checked.stat.ino !== opened.stat.ino
			|| checked.stat.dev !== stat.dev || checked.stat.ino !== stat.ino) throw new Error(invalidPath);
		const compressed = isArchive(path);
		const limit = limits.bytes;
		const buffer = Buffer.alloc(limit + 1);
		let size = 0;
		if (compressed) {
			const input = opened.file.createReadStream({ autoClose: false, signal });
			const decoded = archiveDecoder(path);
			input.on('error', (error) => decoded.destroy(error));
			input.pipe(decoded);
			let skip = offset;
			try {
				for await (const chunk of decoded as AsyncIterable<Buffer>) {
					const start = Math.min(skip, chunk.length);
					skip -= start;
					size += chunk.copy(buffer, size, start, Math.min(chunk.length, start + buffer.length - size));
					if (size === buffer.length) break;
				}
			} finally {
				input.destroy();
				decoded.destroy();
			}
		} else {
			while (size < buffer.length && offset + size < opened.stat.size) {
				const { bytesRead } = await opened.file.read(buffer, size, buffer.length - size, offset + size);
				if (!bytesRead) break;
				size += bytesRead;
			}
		}
		signal.throwIfAborted();
		const more = size > limit;
		const bytes = buffer.subarray(0, Math.min(limit, size));
		let content: string | undefined;
		try {
			// 续读从最后一个完整 UTF-8 字符之后开始。
			const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: more });
			if ((!bytes.length || decoded) && !decoded.includes('\0')) content = decoded;
		} catch { /* 非 UTF-8 文件用 Base64 保留原字节。 */ }
		const consumed = content === undefined ? bytes.length : Buffer.byteLength(content);
		return { kind: 'file' as const, encoding: content === undefined ? 'base64' : 'utf-8',
			content: content ?? bytes.toString('base64'), offset, nextOffset: more ? offset + consumed : undefined,
			...(compressed && { decompressed: true }) };
	} finally {
		await opened.file.close();
	}
}

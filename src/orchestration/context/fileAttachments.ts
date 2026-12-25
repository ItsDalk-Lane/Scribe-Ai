import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { basename, isAbsolute, extname } from 'node:path';
import { isImageFile } from '../../tools/support/imageData';
import { openToolFile, resolveToolPath } from '../../tools/support/pathUtils';
import type { NoteRef, RunContext, TaskRequest } from '../../types';
import { pdfAttachmentPath } from './pdfAttachments';

export type FileParseKind = 'pdf' | 'document' | 'image';

const documentExtensions = ['doc', 'docx', 'ppt', 'pptx'];
const imageExtensions = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff'];
export const MAX_FILE_UPLOAD_BYTES = 100 * 1024 * 1024;

/** 需要走文件解析通道的附件；普通文本笔记仍由 Read 工具处理。 */
export function fileAttachmentPath(ref: NoteRef): boolean {
	if (ref.editorText || ref.kind === 'folder' || ref.lines !== undefined || (isAbsolute(ref.path) && ref.addedExternal !== true)) return false;
	const kind = parseKind(ref.path);
	// 原生图片通道已支持 PNG/JPEG/GIF/WebP；只有它也不支持的图片在正常路由中直接走文件解析。
	return kind === 'document' || (kind === 'image' && !isImageFile(ref.path));
}

/** 与原生图片通道相同的本地附件范围，供主模型不支持图片时改走文件解析。 */
export function imageAttachmentPath(ref: NoteRef): boolean {
	return !ref.editorText && ref.kind !== 'folder' && ref.lines === undefined && isImageFile(ref.path);
}

export function imageAttachmentSources(request: Pick<TaskRequest, 'refs'>): string[] {
	return [...new Set(request.refs.filter(imageAttachmentPath).map(({ path }) => path))];
}

export function fileParseKind(path: string): FileParseKind | undefined {
	return parseKind(path);
}

export function fileAttachmentSources(request: Pick<TaskRequest, 'refs'>, includePdf: boolean, includeImages = false): string[] {
	const sources = request.refs.filter((ref) => fileAttachmentPath(ref) || includePdf && pdfAttachmentPath(ref)
		|| includeImages && imageAttachmentPath(ref)).map(({ path }) => path);
	return [...new Set(sources)];
}

function parseKind(path: string): FileParseKind | undefined {
	const extension = extname(path).slice(1).toLowerCase();
	if (extension === 'pdf') return 'pdf';
	if (documentExtensions.includes(extension)) return 'document';
	if (imageExtensions.includes(extension)) return 'image';
	return undefined;
}

export function fileMimeType(path: string): string {
	return {
		pdf: 'application/pdf',
		doc: 'application/msword',
		docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
		ppt: 'application/vnd.ms-powerpoint',
		pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
		png: 'image/png',
		jpg: 'image/jpeg',
		jpeg: 'image/jpeg',
		gif: 'image/gif',
		webp: 'image/webp',
		bmp: 'image/bmp',
		tif: 'image/tiff',
		tiff: 'image/tiff',
	}[extname(path).slice(1).toLowerCase()] ?? 'application/octet-stream';
}

/** 读取整份附件，校验格式并固定文件身份，供上传后重新核对。 */
export async function readFileAttachment(ctx: RunContext, path: string) {
	const resolve = async () => {
		const resolved = await resolveToolPath(ctx, path, 'read', { readCache: true });
		if (ctx.permissions.readLines?.(resolved.absolutePath)) throw new Error('此文件未授权为完整附件。');
		return resolved;
	};
	const resolved = await resolve();
	const kind = fileParseKind(path);
	if (!kind) throw new Error('不属于文件解析支持的格式。');
	const { file, size } = await openToolFile(resolved);
	try {
		if (!size) throw new Error('文件附件不能为空。');
		const limit = kind === 'image' ? 64 * 1024 * 1024 : MAX_FILE_UPLOAD_BYTES;
		if (size > limit) throw new Error('文件附件不能超过 ' + (limit / 1024 / 1024) + ' MiB。');
		const buffer = Buffer.alloc(size + 1);
		let read = 0;
		while (read < buffer.length) {
			ctx.signal.throwIfAborted();
			const { bytesRead } = await file.read(buffer, read, buffer.length - read, read);
			if (!bytesRead) break;
			read += bytesRead;
		}
		if (read !== size) throw new Error('文件附件已变化，请重新选择后发送。');
		if (!validSignature(kind, path, buffer.subarray(0, Math.min(read, 16)))) {
			throw new Error('附件内容与扩展名不符，或不是受支持的文档格式。');
		}
		const recheck = async () => {
			const current = await resolve();
			if (current.absolutePath !== resolved.absolutePath || current.stat?.ino !== resolved.stat?.ino
				|| current.stat?.dev !== resolved.stat?.dev || current.stat?.size !== size
				|| current.stat?.mtimeMs !== resolved.stat?.mtimeMs || current.stat?.ctimeMs !== resolved.stat?.ctimeMs) {
				throw new Error('文件附件已变化，请重新选择后发送。');
			}
		};
		await recheck();
		const bytes = buffer.subarray(0, read);
		return { filename: basename(path), bytes, fingerprint: createHash('sha256').update(bytes).digest('hex'), recheck };
	} finally {
		await file.close();
	}
}

function validSignature(kind: FileParseKind, path: string, bytes: Buffer): boolean {
	const extension = extname(path).slice(1).toLowerCase();
	if (kind === 'pdf') return /^%PDF-[12]\.\d/u.test(bytes.toString('latin1'));
	if (kind === 'image') {
		if (extension === 'bmp') return bytes.toString('ascii', 0, 2) === 'BM';
		if (extension === 'tif' || extension === 'tiff') {
			const header = bytes.toString('ascii', 0, 4);
			return header === 'II*\0' || header === 'MM\0*' || header === 'II+\0' || header === 'MM\0+';
		}
		if (extension === 'png') return bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
		if (extension === 'jpg' || extension === 'jpeg') {
			return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
		}
		if (extension === 'gif') return /^GIF8[79]a$/u.test(bytes.toString('ascii', 0, 6));
		return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
	}
	if (extension === 'docx' || extension === 'pptx') return bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
	return bytes.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
}

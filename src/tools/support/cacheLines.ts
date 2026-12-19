import { Buffer } from 'node:buffer';
import type { ToolContext } from '../../types';
import { TEXT_LINE_BREAK } from './fileAccess';
import { openToolFile } from './pathUtils';
import type { ResolvedToolPath } from './pathUtils';

/** 按打开时的长度读取，命令继续输出不会拖住当前请求；超长单行只保留调用方所需的前缀。 */
export async function* cacheLineBatches(ctx: ToolContext, path: ResolvedToolPath, maxLineChars: number): AsyncGenerator<string[]> {
	if (!path.cacheOutput) throw new Error('Select an output file from this chat.');
	const { file, size } = await openToolFile(path);
	try {
		const buffer = Buffer.alloc(64 * 1024);
		const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
		let pending = '';
		let afterCR = false;
		let position = 0;
		while (position < size) {
			ctx.signal.throwIfAborted();
			const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - position), position);
			if (!bytesRead) throw new Error('Output file changed. Read it again.');
			position += bytesRead;
			let chunk = decoder.decode(buffer.subarray(0, bytesRead), { stream: position < size });
			if (chunk.includes('\0')) throw new Error('Binary output cannot be read as text.');
			if (afterCR && chunk.startsWith('\n')) chunk = chunk.slice(1);
			afterCR = chunk.endsWith('\r');
			const lines = chunk.split(TEXT_LINE_BREAK);
			lines[0] = pending + lines[0]!.slice(0, maxLineChars - pending.length);
			pending = lines.pop()!;
			if (lines.length) yield lines;
		}
		if (pending) yield [pending];
	} finally {
		await file.close();
	}
}

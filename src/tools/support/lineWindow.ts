import { TEXT_LINE_BREAK } from './fileAccess';

// 与文件编辑使用相同的分行规则。游标跳过未请求的行时只计数，避免生成大量字符串。
function advance(text: string, offset: number, limit: number, newline: RegExp) {
	let count = 0;
	newline.lastIndex = offset;
	while (count < limit && newline.test(text)) count++;
	if (count === limit) return { offset: newline.lastIndex, count };
	return { offset: text.length, count: count + Number(offset < text.length && !/[\r\n]$/u.test(text)) };
}

/** 只记下一行的位置，不留原文、逐行索引或权限判断。脚本使用已核验的单一文件版本，普通读取按新指纹核对。 */
export interface LineCursor {
	position?: { line: number; offset: number; fingerprint?: string; lineCount?: number };
}

export function lineWindow(text: string, start: number, end: number, maxChars: number, cursor?: LineCursor, fingerprint?: string) {
	const previous = cursor?.position?.fingerprint === fingerprint ? cursor?.position : undefined;
	const resume = previous && previous.line <= start ? previous : undefined;
	let line = resume?.line ?? 1;
	let offset = resume?.offset ?? 0;
	const newline = new RegExp(TEXT_LINE_BREAK, 'g');
	if (line < start) {
		const skipped = advance(text, offset, start - line, newline);
		line += skipped.count;
		offset = skipped.offset;
	}
	newline.lastIndex = offset;
	const startOffset = offset;
	const lines: string[] = [];
	let room = maxChars;
	// 格式化结果每行另有十进制行号、制表符和换行符。只在跨位数时更新宽度。
	let digits = Number.isFinite(room) ? String(line).length : 0;
	let boundary = digits ? 10 ** digits : Infinity;
	while (offset < text.length && line <= end) {
		const separated = newline.test(text);
		const next = separated ? newline.lastIndex : text.length;
		let stop = next;
		if (separated) {
			stop--;
			if (text[stop] === '\n' && stop > offset && text[stop - 1] === '\r') stop--;
		}
		lines.push(text.slice(offset, stop));
		if (line === boundary) { digits++; boundary *= 10; }
		room -= stop - offset + digits + 2;
		// 多看一行供格式化器判断是否续页，游标停在这行开头。超长首行单独截断后也能续读。
		if (room < 0 && lines.length > 1) break;
		line++;
		offset = next;
	}
	let lineCount = previous?.lineCount;
	if (fingerprint && lineCount === undefined) {
		// 编辑回执需要实际总行数，但未请求的行不需要分配字符串。
		lineCount = line - 1 + advance(text, offset, Infinity, newline).count;
	}
	if (cursor) cursor.position = { line, offset, fingerprint, lineCount };
	return { lines, lineCount, startOffset };
}

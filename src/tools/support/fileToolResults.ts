import { hostReceipt } from './hostReceipt';
import type { ToolContext } from '../../types';
import { objectSchema, type InferSchema } from '../defineTool';

const text = { type: 'string' } as const;
const count = { type: 'integer', minimum: 0 } as const;
export const filePageSchema = objectSchema({
	path: text, fingerprint: text, start: count, end: count, lineCount: count,
}, ['path', 'fingerprint', 'start', 'end', 'lineCount']);
export const imageContentSchema = objectSchema({ type: { const: 'image' }, mimeType: text, data: text }, ['type', 'mimeType', 'data']);

// 只有实际包含完整行的文本页或空文件能携带候选凭据，普通文字和图片没有这个字段。
const imageSourceSchema = objectSchema({ kind: { enum: ['file', 'cache', 'url'] }, path: text, resolved: text }, ['kind', 'path']);

export const readResultSchema = {
	oneOf: [
		text,
		objectSchema({ kind: { const: 'page' }, content: text, range: filePageSchema }, ['kind', 'content', 'range']),
		objectSchema({ kind: { const: 'image' }, content: text, image: imageContentSchema, source: imageSourceSchema }, ['kind', 'content', 'image']),
	],
} as const;
export type ReadResult = InferSchema<typeof readResultSchema>;

export function renderRead(result: ReadResult) {
	if (typeof result === 'string') return result;
	if (result.kind === 'image') return Promise.resolve({ content: result.content, images: [result.image],
		...(result.source && { imageSources: [result.source] }) });
	const { start, end, lineCount } = result.range;
	if (start > end || end > lineCount || (start === end && lineCount !== 0)) {
		throw new Error('Read range inconsistent with file line count.');
	}
	return hostReceipt({ content: result.content, fileRead: result.range });
}

const noteChange = {
	oneOf: [
		objectSchema({ path: text, before: text, after: text }, ['path', 'after']),
		objectSchema({ path: text, omitted: { const: true } }, ['path', 'omitted']),
	],
} as const;
const fileChangeSchema = {
	oneOf: [
		objectSchema({ operation: { const: 'unchanged' }, path: text, approvedText: text }, ['operation', 'path', 'approvedText']),
		objectSchema({
			operation: { enum: ['created', 'modified'] }, path: text, backup: text,
			annotationReceipt: text, approvedText: text, noteChange,
		}, ['operation', 'path']),
	],
} as const;
export type FileChangeResult = InferSchema<typeof fileChangeSchema>;

function renderFileChange(value: FileChangeResult, ctx: Pick<ToolContext, 'toolName'> & { batchEntry?: true }) {
	const { path, operation, approvedText } = value;
	if (operation === 'unchanged') return `The user kept the original text of ${path}. Continue with this confirmed text:\n\n${approvedText}`;
	const { backup, annotationReceipt, noteChange: change } = value;
	const revised = approvedText !== undefined;
	const content = `${operation === 'created' ? 'Created' : 'Updated'} ${path}.`
		+ (!revised && !ctx.batchEntry && ctx.toolName === 'Write' ? '\nSubmitted content saved. Verify the original scope without rewriting.' : '')
		+ (!revised && !ctx.batchEntry && ctx.toolName === 'Edit' ? '\nThe app verified the previous version and applied the exact replacement. Other content was preserved.' : '')
		+ (annotationReceipt ? '\n' + annotationReceipt : '')
		+ (backup ? `\nBacked up the original before modification to ${backup}.` : '')
		+ (revised ? `\nThe user edited the draft during approval. Continue with the text actually saved:\n\n${approvedText}` : '');
	if (!change) return content;
	// 新建笔记的快照在进程内保留 before 字段，JSON 数据中省略 undefined。
	const snapshot = 'omitted' in change || 'before' in change ? change : { path: change.path, before: undefined, after: change.after };
	return hostReceipt({ content, noteChange: snapshot });
}

export const fileChangeOutput = { outputSchema: fileChangeSchema, render: renderFileChange };

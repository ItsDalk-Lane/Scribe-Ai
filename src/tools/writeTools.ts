import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import type { App } from 'obsidian';
import type { ToolDefinition } from '../types';
import { defineTool, objectSchema, omitUnsetOptions } from './defineTool';
import { fileFieldError, prepareFileMutation } from './support/fileAccess';
import { nonEmptyText } from './support/toolInput';
import { fileChangeOutput } from './support/fileToolResults';

const stringProperty = { type: 'string' } as const;
export const editTextNotFound = 'Text to replace not found in file.';

const write = defineTool({
	name: 'Write',
	description: 'Write UTF-8 in an existing folder. Before overwriting, Read the entire current version in pages if needed. Prefer Edit for local changes.',
	inputSchema: objectSchema({ file_path: stringProperty, content: stringProperty }, ['file_path', 'content']),
	...fileChangeOutput,
	fieldError: fileFieldError,
	isReadOnly: false,
	effects: ['file-write', 'outside-vault'],
	prepare({ file_path, content }, ctx) {
		const path = nonEmptyText(file_path, 'file_path');
		return prepareFileMutation(ctx, path, (_before, requireFullRead) => {
			requireFullRead();
			return content;
		}, { allowMissing: true });
	},
});

const edit = defineTool({
	name: 'Edit',
	description: 'Read first. Replace exact text, unique unless replace_all. To apply a shared annotation pass annotation_key and its full quote as old_string. Set annotation_key to null for independent edits to annotated quotes.',
	inputSchema: objectSchema({
		file_path: stringProperty,
		old_string: stringProperty,
		new_string: stringProperty,
		replace_all: { type: 'boolean', default: false },
		annotation_key: { type: ['string', 'null'] },
	}, ['file_path', 'old_string', 'new_string']),
	...fileChangeOutput,
	fieldError: fileFieldError,
	adaptLegacyInput: omitUnsetOptions,
	isReadOnly: false,
	effects: ['file-write', 'outside-vault'],
	prepare(input, ctx) {
		const path = nonEmptyText(input.file_path, 'file_path');
		const { old_string: oldText, new_string: newText, replace_all: replaceAll = false } = input;
		const key = input.annotation_key == null ? undefined : nonEmptyText(input.annotation_key, 'annotation_key');
		if (key && replaceAll) throw new Error('Annotation edits must replace exactly the corresponding quote.');
		return prepareFileMutation(ctx, path, (before, requireFullRead) =>
			editText(before ?? '', oldText, newText, replaceAll, requireFullRead), { allowMissing: !key && oldText === '',
				...(input.annotation_key === undefined && { unboundQuote: oldText }), ...(key && { annotation: { key, oldText, newText } }) });
	},
});

const notebookEdit = defineTool({
	name: 'NotebookEdit',
	description: 'Replace, insert, or delete a Jupyter notebook cell. Read the notebook first. Use its cell ID or cell-N for legacy cells without IDs, where N is a zero-based position. Insertion without an ID goes at the beginning. The selected execution mode determines whether approval is needed.',
	inputSchema: objectSchema({
		notebook_path: stringProperty,
		cell_id: stringProperty,
		new_source: stringProperty,
		cell_type: { type: 'string', enum: ['code', 'markdown'] },
		edit_mode: { type: 'string', enum: ['replace', 'insert', 'delete'], default: 'replace' },
	}, ['notebook_path']),
	...fileChangeOutput,
	fieldError: fileFieldError,
	adaptLegacyInput: omitUnsetOptions,
	isReadOnly: false,
	effects: ['file-write', 'outside-vault'],
	prepare(input, ctx) {
		const path = nonEmptyText(input.notebook_path, 'notebook_path');
		if (extname(path).toLowerCase() !== '.ipynb') throw new Error('Select a .ipynb Jupyter notebook.');
		const { edit_mode: mode = 'replace', cell_type: type } = input;
		const id = mode === 'insert' && input.cell_id === undefined ? undefined : nonEmptyText(input.cell_id, 'cell_id');
		if (mode !== 'delete' && input.new_source === undefined) throw new Error(fileFieldError('new_source'));
		const source = input.new_source ?? '';
		if (mode === 'insert' && type === undefined) throw new Error(fileFieldError('cell_type'));
		return prepareFileMutation(ctx, path, (before) => editNotebook(before ?? '', mode, id, source, type));
	},
});

export const writeTools = (app?: App): ToolDefinition[] => [write, edit, {
	...notebookEdit,
	// 通用工作区由模型按需查找，避免为生成工具清单扫描目录。
	isVisible: (ctx) => ctx.task?.request.workspace?.mode === 'directory'
		|| Boolean(app?.vault.getFiles?.().some((file) => file.extension.toLowerCase() === 'ipynb')),
}];

function editText(text: string, oldText: string, newText: string, replaceAll: boolean, requireFullRead: () => void): string {
	if (oldText === newText) throw new Error('Replacement is identical to the original.');
	if (!oldText) {
		if (text) throw new Error('An empty old_string is allowed only for an empty file.');
		requireFullRead();
		return newText;
	}
	if (text.includes('\r\n') && !text.replaceAll('\r\n', '').includes('\n')) {
		oldText = oldText.replace(/\r?\n/g, '\r\n');
		newText = newText.replace(/\r?\n/g, '\r\n');
	}
	const start = text.indexOf(oldText);
	if (start === -1) throw new Error(editTextNotFound);
	if (start === 0 && (oldText.length === text.length || (replaceAll && !text.replaceAll(oldText, '')))) requireFullRead();
	if (replaceAll) return text.replaceAll(oldText, () => newText);
	if (text.indexOf(oldText, start + 1) !== -1) throw new Error('Multiple matches. Supply more context or use replace_all.');
	return text.slice(0, start) + newText + text.slice(start + oldText.length);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function editNotebook(
	text: string,
	mode: 'replace' | 'insert' | 'delete',
	id: string | undefined,
	source: string,
	type: 'code' | 'markdown' | undefined,
): string {
	const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
	let notebook: unknown;
	try {
		notebook = JSON.parse(text.slice(bom.length));
	} catch {
		throw new Error('Cannot parse Jupyter notebook.');
	}
	if (!isObject(notebook) || notebook.nbformat !== 4 || typeof notebook.nbformat_minor !== 'number'
		|| !Array.isArray(notebook.cells) || !notebook.cells.every(isObject)) {
		throw new Error('Not a valid version 4 Jupyter notebook.');
	}
	const cells: Record<string, unknown>[] = notebook.cells;
	const exact = id === undefined ? -1 : cells.findIndex((cell) => cell.id === id);
	const index = exact >= 0 || id === undefined ? exact
		: cells.findIndex((cell, position) => cell.id === undefined && id === `cell-${position}`);
	if (id !== undefined && index < 0) throw new Error('Jupyter cell not found.');
	if (mode === 'insert') {
		const cell: Record<string, unknown> = { cell_type: type, metadata: {}, source: splitSource(source) };
		if (notebook.nbformat_minor >= 5) cell.id = randomUUID();
		if (type === 'code') Object.assign(cell, { execution_count: null, outputs: [] });
		cells.splice(index + 1, 0, cell);
	} else if (mode === 'delete') {
		cells.splice(index, 1);
	} else {
		const cell = cells[index];
		if (!cell) throw new Error('Jupyter cell not found.');
		cell.cell_type = type ?? cell.cell_type;
		cell.source = typeof cell.source === 'string' ? source : splitSource(source);
		if (cell.cell_type === 'code') Object.assign(cell, { execution_count: null, outputs: [] });
		else {
			delete cell.execution_count;
			delete cell.outputs;
		}
	}
	const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? ' ';
	const ending = text.includes('\r\n') ? '\r\n' : '\n';
	const serialized = JSON.stringify(notebook, null, indent).replaceAll('\n', ending);
	return bom + serialized + (text.endsWith('\n') ? ending : '');
}

function splitSource(source: string): string[] {
	return source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

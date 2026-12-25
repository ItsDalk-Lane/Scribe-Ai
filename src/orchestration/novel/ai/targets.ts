import { randomUUID } from 'node:crypto';
import { notesOf, stepFields, stepKind, type NovelBook, type NovelNote, type NovelSelection } from '../model';
import { isStoryFact, memoryKeys, recordIsCurrent } from '../records';
import { labels, novelToolField } from './instructions';
import { isBookReview } from './review';
import type { NovelPlan, NovelRequest, NovelRow, NovelSource } from './types';

type Target = NovelPlan['targets'][number];
const many = new Set(['chapter', 'scene', 'person', 'world']);
const notFound = () => new Error('创作目标已删除、重名或不属于这一步，请重新选择。');

function validRange(before: string, selection: NovelSelection) {
	const { from, to, text } = selection;
	return Number.isInteger(from) && Number.isInteger(to) && from >= 0 && to >= from && to <= before.length
		&& !/[\udc00-\udfff]/u.test(before.charAt(from)) && !/[\udc00-\udfff]/u.test(before.charAt(to))
		&& before.slice(from, to) === text;
}

export function planTargets(book: NovelBook, request: NovelRequest) {
	const { mode, step, noteId, selection, tool } = request;
	const full = mode === 'full', memory = mode === 'memory';
	const kind = stepKind[step];
	const available = notesOf(book, kind);
	const byId = (id: string): NovelNote => {
		const matches = available.filter(note => note.id === id);
		if (matches.length !== 1) throw notFound();
		return matches[0]!;
	};
	const active = noteId ? byId(noteId) : available[0];
	const field = request.field ?? novelToolField(step, tool ?? 'rewrite');
	if (isBookReview(request)) {
		if (selection || request.pov || request.ids?.length || request.newCount) {
			throw new Error('全书审读不能同时限定选区、视点或写入条目，请先清除局部范围。');
		}
		// Chapters are optional, excludable sources. None of them is a write target.
		return { notes: [] as NovelNote[], targets: [] as Target[], field: 'body' };
	}
	if (!full && !stepFields[step].includes(field)) throw new Error('所选字段与当前步骤不符。');
	if (active && kind === 'world' && field === 'kind' && mode === 'assist') throw new Error('已有设定的种类不可由 AI 修改。');
	if (selection && (full || memory || !active || !validRange(active.fields[field] ?? '', selection))) {
		throw new Error('选区与当前原文不符，请重新选择。');
	}
	if (active?.readOnly && !full) throw new Error('当前笔记存在异常，请先核对。');
	if (mode === 'discuss' || mode === 'review') {
		if (mode === 'discuss' && !request.hint?.trim()) throw new Error('请先输入想讨论的问题。');
		return { notes: active ? [active] : [], targets: [] as Target[], field };
	}
	if (book.readOnly) throw new Error('当前项目处于只读状态。');
	if (memory) {
		if (step !== 10 || !active?.fields.body?.trim() || !active.version) throw new Error('请先保存要提取记录的章节正文。');
		const records = request.newFact ? [] : notesOf(book, 'memory').filter(n => !isStoryFact(n) && n.links.chapters?.includes(active.id));
		if (records.length > 1 || records[0]?.readOnly) throw new Error('本章记录重复或不可写，请先核对。');
		const note = records[0], id = note?.id ?? randomUUID();
		const targets = memoryKeys.map((key): Target => ({
			bookId: book.id, noteId: id, kind: 'memory', field: key,
			label: request.newFact && key === 'summary' ? '独立事实' : labels[key]!, chapterId: active.id,
			before: note?.fields[key] ?? '', version: note?.version ?? '', create: !note, op: 'set',
		}));
		return { notes: [active], targets, field: 'body' };
	}
	const ids = full ? request.ids : undefined;
	const add = full ? request.newCount ?? 0 : 0;
	if (!Number.isSafeInteger(add) || add < 0 || (add && !many.has(kind)) || add > 100) throw new Error('新建条目数量无效。');
	const notes = ids ? ids.map(byId) : full && request.all ? available
		: active && !add ? [active] : [];
	if (new Set(notes.map(note => note.id)).size !== notes.length) throw notFound();
	if (notes.some(note => note.readOnly)) throw new Error('所选条目中有只读笔记，请先核对。');
	const create = add || (!notes.length && !ids && many.has(kind) ? 1 : 0);
	if (!notes.length && !create) throw notFound();
	if (step === 10 && notes.length + create !== 1) throw new Error('正文需要逐章创作，请仅选择当前章或新建一章。');
	const insert = !full && (tool === 'continue' || tool === 'describe' || (selection && selection.from === selection.to));
	const targets: Target[] = [];
	for (const note of [...notes, ...Array.from({ length: create }, () => undefined)]) {
		const id = note?.id ?? randomUUID();
		const keys = full ? stepFields[step] : [field];
		// Name and world kind determine the destination of a new note.
		const required = note ? [] : kind === 'world' ? ['name', 'kind'] : ['name'];
		for (const key of new Set([...required, ...keys])) {
			if (note && kind === 'world' && key === 'kind') continue;
			const before = note?.fields[key] ?? '';
			if (full && request.fillOnly && before.trim()) continue;
			const part = key === field && !full ? selection : undefined;
			const op = insert && key === field ? 'insert' : part ? 'replace' : 'set';
			targets.push({ bookId: book.id, noteId: id, kind, field: key, label: labels[key]!,
				before, version: note?.version ?? '', create: !note, op, ...(part && { selection: part }) });
		}
	}
	if (!targets.length) throw new Error('没有待补全的空白字段。');
	return { notes, targets, field };
}

/** Offsets are UTF-16 offsets from the original editor snapshot, not a search by selected text. */
export function novelAfter(row: NovelRow, value = row.value): string {
	const { before, selection, op } = row;
	if (!value.trim()) throw new Error('采纳的文字不能为空。');
	if (selection && !validRange(before, selection)) throw new Error('原选区无法定位。');
	if (op === 'set' && !selection) return value;
	if (op === 'replace' && selection) return before.slice(0, selection.from) + value + before.slice(selection.to);
	if (op !== 'insert') throw new Error('候选的写入方式无效。');
	const point = selection?.to ?? before.length;
	const separator = !selection && before && !before.endsWith('\n') && !value.startsWith('\n') ? '\n\n' : '';
	return before.slice(0, point) + separator + value + before.slice(point);
}

/** Edits in other sections of a shared note do not invalidate an untouched field. */
export function novelStale(book: NovelBook, row: NovelRow): boolean {
	if (book.readOnly || book.id !== row.bookId) return true;
	const matches = book.notes.filter(o => o.id === row.noteId);
	if (!matches.length) return !row.create;
	const note = matches[0]!;
	return matches.length > 1 || note.kind !== row.kind || !!note.readOnly || (note.fields[row.field] ?? '') !== row.before
		|| !!row.selection && !validRange(row.before, row.selection);
}

export function novelChanged(book: NovelBook, sources: NovelSource[]): NovelSource[] {
	return sources.filter(source => {
		if (!source.noteId) return false; // A manually supplied, independent discussion excerpt.
		const found = book.notes.filter(note => note.id === source.noteId);
		const note = found[0];
		if (!note || found.length !== 1 || note.version !== source.version) return true;
		if (note.readOnly || note.kind === 'memory' && !recordIsCurrent(book, note)) return true;
		return !note.fields[source.field]?.includes(source.text);
	});
}

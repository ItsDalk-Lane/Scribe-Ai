import { novelToolField, novelTools, type NovelRequest, type NovelTool, type NovelRef } from '../../orchestration/novel/ai';
import { novelVisibility } from '../../orchestration/novel/ai/context';
import { planTargets } from '../../orchestration/novel/ai/targets';
import { currentNote, focusKey, noteStep, type NovelBook, type NovelNote, type NovelStep } from '../../orchestration/novel/model';
import { memoryKeys, recordIsCurrent } from '../../orchestration/novel/records';
import type { EditorTarget } from './editor';
import { fieldName, stepName } from './text';

export function nameOf(note: NovelNote, step?: NovelStep) {
	const s = step ?? noteStep(note);
	return note.fields.name || (s ? stepName(s) : fieldName(note.kind));
}

export function requestFor(book: NovelBook, target: EditorTarget, action: string): NovelRequest {
	const {step} = target;
	const note = currentNote(book, step, target.noteId);
	const tool = [...novelTools[step], 'shorten', 'expand', 'describe', 'rewrite', 'review', 'brainstorm'].includes(action)
		? action as NovelTool : undefined;
	const field = target.key ?? (tool ? novelToolField(step, tool) : focusKey[step]);
	const mode = action === 'generate' ? 'full' : action === 'review' ? 'review' : action === 'memory' ? 'memory'
		: action === 'discuss' ? 'discuss' : 'assist';
	const request: NovelRequest = {step, mode, noteId: target.noteId ?? note?.id, count: 1};
	if (mode === 'full') {
		if (!note && [3, 5, 7, 8, 9, 10, 11].includes(step)) request.newCount = 1;
		return request;
	}
	request.field = field;
	if (tool) request.tool = tool;
	if (mode === 'memory') return request;
	if (!target.selection || !note) return request;
	const {selection} = target;
	const before = note.fields[field] ?? '';
	if (selection.text || tool === 'continue' || tool === 'describe') request.selection = selection;
	else if (['rewrite', 'shorten', 'expand', 'review'].includes(action) && before) {
		const from = selection.from === 0 ? 0 : before.lastIndexOf('\n', selection.from - 1) + 1;
		const end = before.indexOf('\n', selection.to);
		const to = end < 0 ? before.length : end;
		if (from < to) request.selection = {from, to, text: before.slice(from, to)};
	}
	return request;
}

export function refFor(book: NovelBook, target: EditorTarget): NovelRef | undefined {
	const note = currentNote(book, target.step, target.noteId);
	if (!note || note.id !== target.noteId && target.noteId || note.readOnly) return;
	const field = target.key ?? focusKey[target.step];
	const raw = note.fields[field] ?? '';
	const text = target.selection?.text || raw;
	if (!text.trim() || !raw.includes(text)) return;
	return {noteId: note.id, field, text, version: note.version, bookId: book.id, label: refName(note, field)};
}

function refName(note: NovelNote, field: string) {
	return Array.from(new Set([nameOf(note, noteStep(note, field)), fieldName(field)])).join(' · ');
}

export function bookReferences(book: NovelBook, query: string, request: NovelRequest) {
	const refs: {ref: NovelRef; partialOnly: boolean}[] = [];
	const filter = query.trim().toLowerCase();
	const {visible} = novelVisibility(book, request, planTargets(book, {...request, hint: '引用', fillOnly: false}));
	for (const note of book.notes) {
		if (note.readOnly || note.kind === 'meta' || note.kind === 'memory' && !recordIsCurrent(book, note)) continue;
		for (const [field, text] of Object.entries(note.fields)) {
			if (!text.trim() || field === 'name' || field === 'kind') continue;
			if (note.kind === 'memory' && field !== 'when' && !memoryKeys.some(key => key === field)) continue;
			const partialOnly = !visible(note, field, true, false);
			if (partialOnly && !visible(note, field, true, true)) continue;
			const label = refName(note, field);
			if (filter && !label.toLowerCase().includes(filter) && !text.toLowerCase().includes(filter)) continue;
			refs.push({ref: {noteId: note.id, version: note.version, field, bookId: book.id, text, label}, partialOnly});
			if (refs.length >= 40) return refs;
		}
	}
	return refs;
}

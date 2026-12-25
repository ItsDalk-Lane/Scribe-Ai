import type { NovelDesk } from '../../../orchestration/novel/desk';
import { notesOf, type NovelBook, type NovelNote } from '../../../orchestration/novel/model';
import { factKeys, guideKeys, isStoryFact, memoryKeys, validFactRange } from '../../../orchestration/novel/records';
import { t } from '../copy';

export type Panel = 'files' | 'author' | 'records' | 'export' | 'journal' | 'recovery' | 'conflict';

export interface ManageProps {
	desk: NovelDesk;
	panel: Panel;
	onClose: () => void;
	onOpen: (id: string) => void;
	onAI: (chapterId: string, newFact?: boolean) => void;
	onPanel: (panel: Panel) => void;
	chapterId?: string;
	recordId?: string;
}

export interface FormProps extends ManageProps {
	busy: boolean;
	onDirty: (dirty: boolean) => void;
	run: (action: () => unknown, done?: () => void) => void;
}

export function relatedRecord(book: NovelBook, chapter?: NovelNote, factId?: string) {
	const matches = book.notes.filter(note => chapter
		? note.kind === 'memory' && note.links.chapters?.includes(chapter.id)
			&& (factId ? isStoryFact(note) && note.id === factId : !isStoryFact(note))
		: !factId && note.kind === 'guide');
	return { note: matches[0], duplicate: matches.length > 1 };
}

export const storyKeys = [...memoryKeys, ...factKeys];

export function chapterSequence(book: NovelBook) {
	return JSON.stringify(notesOf(book, 'chapter').map(note => note.id));
}

export function uniqueEvidence(chapter: NovelNote, text?: string) {
	const body = chapter.fields.body;
	return !!body && !!text?.trim() && body.includes(text) && body.indexOf(text) === body.lastIndexOf(text);
}

export function sameSource(before?: NovelNote, now?: NovelNote) {
	return before?.id === now?.id && before?.version === now?.version && before?.path === now?.path
		&& before?.fields.body === now?.fields.body;
}

export function saveRecord(desk: NovelDesk, reviewed: NovelNote | undefined, chapter: NovelNote | undefined,
	values: Record<string, string>, sequence?: string) {
	const fact = values.fact === 'true' || !!reviewed && isStoryFact(reviewed);
	return desk.apply(t(fact ? 'confirmFact' : chapter ? 'confirmRecord' : 'author'), edit => {
		if (fact && (!chapter || sequence !== undefined && sequence !== chapterSequence(edit.book))) throw new Error(t('staleForm'));
		const { note, duplicate } = fact && !reviewed ? { note: undefined, duplicate: false }
			: relatedRecord(edit.book, chapter, fact ? reviewed?.id : undefined);
		if (duplicate || !sameSource(reviewed, note)) throw new Error(t('staleForm'));
		const fields = Object.fromEntries((fact ? storyKeys : chapter ? memoryKeys : guideKeys).map(key => [key, values[key] ?? '']));
		if (chapter) {
			if (!sameSource(chapter, edit.note(chapter.id))) throw new Error(t('staleForm'));
			if (!fields.summary?.trim() || !uniqueEvidence(chapter, fields.evidence)) throw new Error(t(fact ? 'factHint' : 'recordHint'));
			if (fact) {
				fields.fact = 'true';
				if (!validFactRange(edit.book, chapter.id, fields)) throw new Error(t('invalidRange'));
			}
			fields.confirmed = 'true';
			fields.sourceVersion = chapter.version;
		}
		if (note) {
			for (const [key, value] of Object.entries(fields)) edit.field(note.id, key, value);
			return note.id;
		}
		return edit.add(chapter ? 'memory' : 'guide', fields, undefined, chapter?.id).id;
	});
}

export function moveOrRename(desk: NovelDesk, source: NovelNote, value: string) {
	const title = source.kind === 'meta';
	return desk.apply(t(title ? 'rename' : 'move'), edit => {
		if (!sameSource(source, edit.note(source.id))) throw new Error(t('staleForm'));
		if (title) edit.field(source.id, 'name', value.trim());
		else edit.move(source.id, value.trim());
	});
}

import {
	focusKey, notesOf, stepFields, stepKind,
	type NovelBook, type NovelNote, type NovelSelection, type NovelStep, type StepState,
} from '../../../orchestration/novel/model';

export interface EditorTarget {
	step: NovelStep;
	noteId?: string;
	key?: string;
	selection?: NovelSelection;
}

export interface NovelEditorProps {
	book: NovelBook;
	step: NovelStep;
	noteId?: string;
	busy?: boolean;
	save?: 'saved' | 'saving' | 'dirty' | 'error';
	onGo: (step: NovelStep, noteId?: string) => void;
	onEdit: (id: string, key: string, value: string, composing?: boolean) => void;
	onCreate: (step: NovelStep, name: string, worldKind?: string) => void;
	onMove: (id: string, delta: -1 | 1) => void;
	onLink: (id: string, relation: keyof NovelNote['links'], ids: string[]) => void;
	onSplit: (id: string, offset: number, name: string, sceneIds: string[]) => void;
	onMerge: (id: string, nextId: string) => void;
	onStatus: (step: NovelStep, state: StepState, advance: boolean) => void;
	onOpen: (id: string) => void;
	onAI: (target: EditorTarget, tool: string) => void;
	onQuote: (target: EditorTarget) => void;
	onFocus?: (target: EditorTarget) => void;
	onSave?: () => void;
	onMemory?: (id: string) => void;
	onHistory?: (id: string, key?: string) => void;
}

export const references: Record<NovelStep, readonly NovelStep[]> = {
	1: [], 2: [1], 3: [1, 2], 4: [2, 3], 5: [3, 4], 6: [4, 5], 7: [3, 5],
	8: [6, 7, 11], 9: [8], 10: [8, 9], 11: [],
};

export function referenceNotes(book: NovelBook, note: NovelNote | undefined, source: NovelStep) {
	const kind = stepKind[source];
	if (kind === note?.kind) return [note];
	const list = notesOf(book, kind);
	if (note?.kind === 'chapter' && kind === 'scene') {
		return list.filter(scene => scene.links.chapters?.includes(note.id));
	}
	return list;
}

export function noteSummary(note: NovelNote, step: NovelStep) {
	const fields = [focusKey[step], ...stepFields[step].filter(key => key !== 'name')];
	const text = fields.map(key => note.fields[key]).find(value => value?.trim());
	if (!text) return '';
	const preview = text.trim().replace(/\s+/gu, ' ');
	return preview.length > 96 ? preview.slice(0, 96) + '…' : preview;
}

export function toggleLink(ids: readonly string[], id: string, multiple: boolean) {
	if (ids.includes(id)) return ids.filter(item => item !== id);
	return multiple ? [...ids, id] : [id];
}

/** DOM selection offsets count CRLF as a single character. Preserve the note's actual offsets. */
export function readSelection(text: string, start: number, end: number): NovelSelection {
	const offset = (position: number) => {
		if (!text.includes('\r\n')) return position;
		let index = 0;
		while ((index = text.indexOf('\r\n', index)) !== -1 && index < position) {
			position++;
			index += 2;
		}
		return position;
	};
	const from = offset(start);
	const to = start === end ? from : offset(end);
	return { from, to, text: text.slice(from, to) };
}

export interface Cursor {
	noteId: string;
	key: string;
	text: string;
	selection: NovelSelection;
}

export function currentCursor(note: NovelNote | undefined, cursor?: Cursor) {
	return cursor && note?.id === cursor.noteId && (note.fields[cursor.key] ?? '') === cursor.text
		? cursor : undefined;
}

export function cursorTarget(step: NovelStep, cursor: Cursor, tool?: string): EditorTarget {
	const { noteId, key, selection } = cursor;
	const local = !tool || ['continue', 'describe', 'rewrite', 'shorten', 'expand', 'review'].includes(tool);
	return { step, noteId, key, ...(selection.text.trim() || local && selection.from === selection.to ? { selection } : {}) };
}

/** Never split on a highlighted range, whitespace-only half, CRLF or a UTF-16 surrogate pair. */
export function splitPosition(cursor?: Cursor) {
	if (!cursor || cursor.key !== 'body') return;
	const { text, selection: { from, to } } = cursor;
	if (from !== to || from < 1 || from >= text.length) return;
	const at = text.slice(from - 1, from + 1);
	if (at === '\r\n' || at.length !== Array.from(at).length) return;
	return text.slice(0, from).trim() && text.slice(from).trim() ? from : undefined;
}

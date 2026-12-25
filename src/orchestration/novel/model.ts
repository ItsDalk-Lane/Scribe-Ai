export type NovelStep = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11;
export type NovelKind = 'meta' | 'premise' | 'synopsis' | 'plot' | 'long' | 'person' | 'scene' | 'chapter' | 'world' | 'guide' | 'memory';
export type StepState = 'todo' | 'editing' | 'review' | 'done' | 'skip';
export type Progress = Record<number, StepState>;
export type Relation = 'cast' | 'pov' | 'place' | 'time' | 'chapters' | 'world';

export interface NovelNote {
	id: string;
	kind: NovelKind;
	/** Current Vault-relative path. Never use the title as the write target. */
	path: string;
	version: string;
	order: number;
	fields: Record<string, string>;
	links: Partial<Record<Relation, string[]>>;
	readOnly?: string;
}

export interface NovelBook {
	id: string;
	root: string;
	title: string;
	status: Progress;
	notes: NovelNote[];
	readOnly?: string;
}

export interface NovelSelection {
	from: number;
	to: number;
	text: string;
}

export const novelSteps: readonly NovelStep[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
export const stepKind: Record<NovelStep, NovelKind> = {
	1: 'premise', 2: 'synopsis', 3: 'person', 4: 'plot', 5: 'person', 6: 'long',
	7: 'person', 8: 'scene', 9: 'scene', 10: 'chapter', 11: 'world',
};

export const stepFields: Record<NovelStep, readonly string[]> = {
	1: ['genre', 'reader', 'pitch', 'titles'],
	2: ['synopsis', 'blurb'],
	3: ['name', 'role', 'arc', 'motive', 'goal', 'conflict', 'growth', 'brief'],
	4: ['plot'],
	5: ['outline'],
	6: ['long'],
	7: ['profile'],
	8: ['name', 'pov', 'time', 'place', 'cast', 'conflict', 'events'],
	9: ['plan'],
	10: ['name', 'body'],
	11: ['name', 'kind', 'desc', 'notes'],
};

export const focusKey: Record<NovelStep, string> = {
	1: 'pitch', 2: 'synopsis', 3: 'brief', 4: 'plot', 5: 'outline', 6: 'long',
	7: 'profile', 8: 'events', 9: 'plan', 10: 'body', 11: 'desc',
};

const prerequisites: Record<NovelStep, NovelStep[]> = {
	1: [], 2: [1], 3: [], 4: [2], 5: [3], 6: [4], 7: [5], 8: [6], 9: [8],
	10: [1, 2, 3, 4, 5, 6, 7, 8, 9], 11: [],
};

export function unmetSteps(book: NovelBook, step: NovelStep): NovelStep[] {
	return prerequisites[step].filter(key => book.status[key] !== 'done' && !(key === 9 && book.status[key] === 'skip'));
}

export function notesOf(book: NovelBook, kind: NovelKind): NovelNote[] {
	return book.notes.filter(note => note.kind === kind).sort((a, b) => a.order - b.order || a.path.localeCompare(b.path));
}

export function noteStep(note: NovelNote, field?: string): NovelStep | undefined {
	if (note.kind === 'memory') return 10;
	return [...novelSteps, 11 as const].find(step => stepKind[step] === note.kind && (!field || stepFields[step].includes(field)));
}

export function currentNote(book: NovelBook, step: NovelStep, id?: string): NovelNote | undefined {
	const notes = notesOf(book, stepKind[step]);
	return notes.find(item => item.id === id) ?? notes[0];
}

export function linkedScenes(book: NovelBook, chapterId: string): NovelNote[] {
	return notesOf(book, 'scene').filter(scene => scene.links.chapters?.includes(chapterId));
}

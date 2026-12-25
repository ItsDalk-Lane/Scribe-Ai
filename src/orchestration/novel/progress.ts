import { novelFingerprint } from './format/schema';
import {
	notesOf, noteStep, novelSteps, stepFields, stepKind, unmetSteps, type NovelBook, type NovelNote, type NovelStep, type Progress,
	type StepState,
} from './model';

const downstream: Record<NovelStep, NovelStep[]> = {
	1: [2, 4, 6, 8, 9, 10], 2: [4, 6, 8, 9, 10], 3: [5, 7, 10], 4: [6, 8, 9, 10], 5: [7, 10],
	6: [8, 9, 10], 7: [10], 8: [9, 10], 9: [10], 10: [], 11: [],
};

function review(status: Progress, step: NovelStep) {
	if (status[step] === 'done') status[step] = step === 10 ? 'todo' : 'review';
}

export function markChanged(book: NovelBook, status: Progress, note: NovelNote, field?: string) {
	const step = noteStep(note, field);
	if (!step || note.kind === 'memory') return;
	if (status[step] === 'todo' && step < 10) status[step] = 'editing';
	else if (status[step] === 'skip') status[step] = 'editing';
	else review(status, step);
	for (const next of downstream[step]) review(status, next);
	if (note.kind === 'person' || note.kind === 'world') {
		const scenes = book.notes.filter(n => n.kind === 'scene' && Object.values(n.links).some(ids => ids.includes(note.id)));
		if (scenes.length) {
			for (const s of [8, 9, 10] as const) review(status, s);
		}
	}
}

export function setProgress(book: NovelBook, step: NovelStep, state: StepState): Progress {
	if (step === 11 || (state === 'skip' && step !== 9) || step === 10 && state !== 'todo' && state !== 'done') {
		throw new Error('该步骤不支持这个进度。');
	}
	if (state === 'done') {
		const unmet = unmetSteps(book, step);
		if (unmet.length) throw new Error('请先确认完成第 ' + unmet.join('、') + ' 步。');
		const entities = notesOf(book, stepKind[step]);
		if (!entities.length || entities.some(n => n.readOnly) || !entities.some(n => stepFields[step]
			.some(key => (step !== 10 || key === 'body') && n.fields[key]?.trim()))) throw new Error('请先完成该步骤的内容并检查只读笔记。');
	}
	const status = {...book.status, [step]: state};
	if (book.status[step] === 'done' && !['done', 'skip'].includes(state)) {
		for (const next of downstream[step]) review(status, next);
	}
	return status;
}

/** Snapshots make external Markdown edits visible across a restart without rewriting any project on open. */
export type Confirmations = Partial<Record<NovelStep, string>>;

export function stepVersion(book: NovelBook, step: NovelStep) {
	return novelFingerprint(JSON.stringify(notesOf(book, stepKind[step]).map(note => [
		note.id, stepFields[step].map(key => note.fields[key] ?? ''), step === 8 ? note.links : null,
	])));
}

export function confirmations(book: NovelBook): Confirmations {
	return Object.fromEntries(novelSteps.filter(step => book.status[step] === 'done').map(step => [step, stepVersion(book, step)]));
}

export function checkConfirmed(book: NovelBook, prior: Confirmations): NovelBook {
	const status = {...book.status};
	for (const step of novelSteps) {
		if (!prior[step] || status[step] !== 'done' || prior[step] === stepVersion(book, step)) continue;
		review(status, step);
		for (const next of downstream[step]) review(status, next);
	}
	return {...book, status};
}

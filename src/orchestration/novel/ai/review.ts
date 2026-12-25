import type { NovelNote } from '../model';
import type { NovelPlan, NovelRequest, NovelSource } from './types';

export const isBookReview = (r: NovelRequest) => r.step === 10 && r.mode === 'review' && r.all === true;

export function sourceId(note: NovelNote, field: string, text: string) {
	return JSON.stringify([note.id, field, note.fields[field]?.indexOf(text), text.length]);
}

/** Review exclusions also hide chapter-derived evidence and scenes from secondary search. */
export function reviewChapters(chapters: NovelNote[], r: NovelRequest) {
	if (!isBookReview(r)) return;
	const excluded = new Set(r.exclude);
	const hidden = (note: NovelNote, field: string) => excluded.has(note.id)
		|| excluded.has(sourceId(note, field, note.fields[field] ?? ''));
	const names = new Map<string, string>(), skipped = new Map<string, string>();
	for (const [index, chapter] of chapters.entries()) {
		names.set(chapter.id, ['第 ' + (index + 1) + ' 章', !hidden(chapter, 'name') && chapter.fields.name].filter(Boolean).join(' · '));
		const reason = chapter.readOnly || !chapter.version ? '只读或版本无效' : hidden(chapter, 'body') ? '作者已排除'
			: !chapter.fields.body?.trim() ? '正文为空' : undefined;
		if (reason) skipped.set(chapter.id, reason);
	}
	const eligible = (id: string) => names.has(id) && !skipped.has(id);
	const visible = (note: NovelNote, field: string) => {
		if (hidden(note, field)) return false;
		if (note.kind === 'chapter') return eligible(note.id);
		if (note.kind === 'scene') return !note.links.chapters?.some(id => !eligible(id));
		if (note.kind === 'memory') return eligible(note.links.chapters?.[0] ?? '') && !hidden(note, 'evidence')
			&& ['starts', 'learned', 'ends'].every(key => !note.fields[key] || eligible(note.fields[key]));
		return true;
	};
	return { names, skipped, visible, chapters };
}

type Coverage = NonNullable<NovelPlan['coverage']>;

/** Count actual material after budgeting, independently of what was available at preview time. */
export function reviewCoverage(chapters: NovelNote[], sources: NovelSource[]): Coverage {
	const body = new Map(chapters.map(ch => [ch.id, ch.fields.body]));
	const full = new Set<string>(), excerpts = new Set<string>(), records = new Set<string>();
	for (const source of sources) {
		if (source.field === 'evidence') records.add(source.noteId);
		if (source.field !== 'body' || !body.has(source.noteId)) continue;
		if (source.text === body.get(source.noteId)) full.add(source.noteId);
		else excerpts.add(source.noteId);
	}
	for (const id of full) excerpts.delete(id);
	return { chapters: chapters.length, full: full.size, excerpts: excerpts.size, records: records.size };
}
